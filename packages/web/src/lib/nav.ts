import { batch, computed, signal } from '@preact/signals';
import { isRecord, isString, isStringArray } from './guards';
import { load, save } from './storage';
import {
  besideSide,
  evenSplit,
  fromSaved,
  gridOf,
  layoutOf,
  leaves,
  mapLeaves,
  moveSplit,
  removeLeaf,
  splitLeaf,
  toSaved,
  type Side,
  type Tree,
  type Zone,
} from './tiles';

/**
 * Where a pane is: a new, not yet created chat, or a session (chat or
 * terminal). There is no stack: the sidebar switches between chats, so a
 * switch replaces the route instead of pushing a screen. On a wide screen a
 * chat's Changes (`changes`) and a document it wrote (`doc`, by its path) can
 * have a tile of their own beside it (screens/tool-pane.tsx).
 */
export type Route =
  | { name: 'new' }
  | { name: 'session'; id: string }
  | { name: 'changes'; id: string }
  | { name: 'doc'; id: string; path: string };

export function routeHash(r: Route): string {
  if (r.name === 'new') return '#/';
  const id = encodeURIComponent(r.id);
  if (r.name === 'changes') return `#/changes/${id}`;
  if (r.name === 'doc') return `#/doc/${id}/${encodeURIComponent(r.path)}`;
  return `#/s/${id}`;
}

export function parseHash(hash: string): Route | null {
  const path = hash.replace(/^#/, '').split('?')[0] ?? '';
  if (path === '' || path === '/') return { name: 'new' };
  const m = /^\/s\/(.+)$/.exec(path);
  if (m?.[1]) return { name: 'session', id: decodeURIComponent(m[1]) };
  const c = /^\/changes\/([^/]+)$/.exec(path);
  if (c?.[1]) return { name: 'changes', id: decodeURIComponent(c[1]) };
  const d = /^\/doc\/([^/]+)\/(.+)$/.exec(path);
  if (d?.[1] && d[2]) return { name: 'doc', id: decodeURIComponent(d[1]), path: decodeURIComponent(d[2]) };
  return null;
}

/** The session a pane belongs to: its own, or the chat its Changes or document are of. */
export const routeSession = (r: Route): string | undefined => (r.name === 'new' ? undefined : r.id);

/**
 * The main area is one pane, or on a wide screen several (tiles), laid out
 * by a split tree the user makes (lib/tiles.ts). One of them is the focused
 * pane: the sidebar opens chats in it, and it is what the address shows. `k`
 * keeps a pane's screen the same instance while its route changes (a new chat
 * becoming its session) and while the tiles around it move.
 */
export interface Pane {
  k: number;
  r: Route;
}

export const MAX_PANES = 4;
const LAST = 'pc.lastChat';
/** The tiles: `{ tree, focus }`, each leaf of the tree its route's address. */
const LAYOUT = 'pc.tiles';
/** Before the tree: the panes' addresses, the focused one, and the lines of a layout by count. */
const OLD_PANES = 'pc.panes';
const OLD_FOCUS = 'pc.paneFocus';
const OLD_SPLITS = 'pc.tileSplits';
const SAVED = 'pc.savedSplit';
const NEW: Route = { name: 'new' };

let nextKey = 1;
const pane = (r: Route): Pane => ({ k: nextKey++, r });
const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);
const same = (a: Route, b: Route): boolean => routeHash(a) === routeHash(b);
const byKey =
  (k: number) =>
  (p: Pane): boolean =>
    p.k === k;

/** Where the panes are. */
export const layout = signal<Tree<Pane>>({ leaf: pane(NEW) });
/** Every pane, in the tree's order (left to right, top to bottom within a split). */
export const panes = computed<Pane[]>(() => leaves(layout.value));

const frac = (x: unknown, d: number): number => (typeof x === 'number' && x > 0.05 && x < 0.95 ? x : d);

/** The tiles of before (two, three or four, laid out by count, with their `lines`) as a tree. */
function oldGrid<T>(items: T[], lines: unknown): Tree<T> | null {
  const v = isRecord(lines) ? lines : {};
  const s = {
    col: frac(v['col'], 0.5),
    row: frac(v['row'], 0.5),
    a: frac(v['a'], 1 / 3),
    b: frac(v['b'], 2 / 3),
  };
  // Three were in a row in a main area at least 1260 points wide (beside the sidebar).
  return gridOf(
    items,
    s.a < s.b ? s : { ...s, a: 1 / 3, b: 2 / 3 },
    typeof innerWidth === 'number' && innerWidth >= 1580,
  );
}

/** A tree of routes from storage: each chat once, at most four. */
function routesFrom(v: unknown): Tree<Route> | null {
  const t = fromSaved(v, parseHash, MAX_PANES);
  if (!t) return null;
  const seen = new Set<string>();
  let out: Tree<Route> | null = t;
  for (const r of leaves(t)) {
    const h = routeHash(r);
    if (seen.has(h) && out) out = removeLeaf(out, (x) => x === r).tree;
    seen.add(h);
  }
  return out;
}

/**
 * Tiles put away: a chat opened alone from the sidebar while several were
 * side by side. Opening one of them from the sidebar brings them all back, as
 * they were and with the same sizes. Making new tiles forgets them.
 */
export interface SavedSplit {
  tree: Tree<Route>;
}

function restoreSaved(): SavedSplit | null {
  const v = load<unknown>(SAVED, null, (x): x is unknown => x === null || isRecord(x));
  if (!isRecord(v)) return null;
  // Before the tree: the routes, laid out by count.
  const tree = isStringArray(v['routes'])
    ? oldGrid(
        v['routes']
          .map(parseHash)
          .filter((r): r is Route => r !== null)
          .slice(0, MAX_PANES),
        v['splits'],
      )
    : routesFrom(v['tree']);
  return tree && leaves(tree).length > 1 ? { tree } : null;
}

export const savedSplit = signal<SavedSplit | null>(restoreSaved());

function keepSplit(next: SavedSplit | null): void {
  savedSplit.value = next;
  save(SAVED, next && { tree: toSaved(next.tree, routeHash) });
}

/** The tiles on screen, to put away (none when there is one pane). */
function current(): SavedSplit | null {
  return panes.peek().length > 1 ? { tree: mapLeaves(layout.peek(), (p) => p.r) } : null;
}

/** The sessions in the tiles put away. */
export const savedIds = computed(() => {
  const saved = savedSplit.value;
  return new Set((saved ? leaves(saved.tree) : []).flatMap((r) => (r.name === 'session' ? [r.id] : [])));
});
export const focused = signal(0);
/** The focused pane's route. */
export const route = computed<Route>(() => panes.value[focused.value]?.r ?? NEW);

let started = false;

function saveLayout(): void {
  save(LAYOUT, { tree: toSaved(layout.peek(), (p) => routeHash(p.r)), focus: focused.peek() });
}

/** The tiles as `next` (none: a new chat alone), the pane with key `focus` focused. */
function commit(next: Tree<Pane> | null, focus: number | undefined, write = true): void {
  const t = next ?? { leaf: pane(NEW) };
  const list = leaves(t);
  const f = Math.max(
    0,
    list.findIndex((p) => p.k === focus),
  );
  batch(() => {
    layout.value = t;
    focused.value = f;
  });
  const r = list[f]?.r ?? NEW;
  save(LAST, r.name === 'session' ? r.id : null);
  saveLayout();
  if (write && started && location.hash !== routeHash(r))
    history.replaceState(history.state, '', `${location.pathname}${location.search}${routeHash(r)}`);
}

/** The focused pane's key. */
const focusKey = (): number | undefined => panes.peek()[focused.peek()]?.k;

/**
 * Whether pane `k` is the focused one now. For a tile that puts the keyboard in itself
 * after it shows (an effect, after paint): a key pressed before then may have focused
 * another tile, and focus moved into this one would take it back (app.tsx).
 */
export const isFocusedPane = (k: number): boolean => focusKey() === k;

/** One pane, alone. */
function alone(r: Route): void {
  const p = pane(r);
  commit({ leaf: p }, p.k);
}

const isLayout = (x: unknown): x is Record<string, unknown> | null => x === null || isRecord(x);

/** The tiles as they were left: the stored tree, or the panes of before laid out as they were. */
function restoreLayout(): { tree: Tree<Route>; focus: number } | null {
  const v = load<Record<string, unknown> | null>(LAYOUT, null, isLayout);
  if (v) {
    const tree = routesFrom(v['tree']);
    return tree && { tree, focus: isNumber(v['focus']) ? v['focus'] : 0 };
  }
  const routes = load<string[]>(OLD_PANES, [], isStringArray)
    .map(parseHash)
    .filter((r): r is Route => r !== null)
    .filter((r, i, all) => all.findIndex((x) => same(x, r)) === i)
    .slice(0, MAX_PANES);
  const tree = oldGrid(routes, load<unknown>(OLD_SPLITS, null, isRecord));
  return tree && { tree, focus: load(OLD_FOCUS, 0, isNumber) };
}

/**
 * Launch opens what was open last time (or a new chat). Switching chats
 * replaces the history entry, so the browser's back button does not walk
 * through every chat ever opened.
 */
export function startNav(): void {
  if (started) return;
  started = true;
  const saved = restoreLayout();
  const fromHash = parseHash(location.hash) ?? NEW;
  const bare = location.hash === '' || location.hash === '#/';
  if (saved && leaves(saved.tree).length > 1) {
    const tree = mapLeaves(saved.tree, pane);
    const list = leaves(tree);
    const at = list.findIndex((p) => same(p.r, fromHash));
    if (bare || at >= 0) commit(tree, list[at >= 0 && !bare ? at : saved.focus]?.k);
    else alone(fromHash);
  } else {
    let r = fromHash;
    if (r.name === 'new' && bare) {
      const last = load<string | null>(LAST, null, (v): v is string | null => v === null || isString(v));
      if (last) r = { name: 'session', id: last };
    }
    alone(r);
  }
  // The layout of before is kept as the tree from now on.
  save(OLD_PANES, null);
  save(OLD_FOCUS, null);
  save(OLD_SPLITS, null);
  addEventListener('hashchange', () => {
    const next = parseHash(location.hash);
    if (next && !same(next, route.peek())) show(next, false);
  });
}

/** `r` in pane `k`, in place of what it shows. */
const withRoute = (t: Tree<Pane>, k: number, r: Route): Tree<Pane> =>
  mapLeaves(t, (p) => (p.k === k ? { k, r } : p));

/** In the focused pane, or the pane that already shows it. */
function show(r: Route, write = true): void {
  const at = panes.peek().find((p) => same(p.r, r));
  if (at) return commit(layout.peek(), at.k, write);
  const f = focusKey() ?? 0;
  commit(withRoute(layout.peek(), f, r), f, write);
}

export function openChat(id: string): void {
  show({ name: 'session', id });
}

/**
 * A chat picked in the sidebar. On a screen wide enough for tiles (`canTile`): one of the tiles is
 * focused; another chat is shown alone and the tiles are put away; a chat of
 * the tiles put away brings them back. Otherwise it is shown in the focused pane.
 */
export function openFromList(id: string, canTile: boolean): void {
  const r: Route = { name: 'session', id };
  if (!canTile || panes.peek().some((p) => same(p.r, r))) return show(r);
  const now = current();
  const saved = savedSplit.peek();
  if (saved && leaves(saved.tree).some((x) => same(x, r))) {
    // Back as they were; what was on screen alone is let go, tiles on screen are put away instead.
    keepSplit(now);
    const tree = mapLeaves(saved.tree, pane);
    return commit(tree, leaves(tree).find((p) => same(p.r, r))?.k);
  }
  if (now === null) return show(r);
  keepSplit(now);
  alone(r);
}

/**
 * A new chat. From the sidebar or the keyboard on a screen wide enough for tiles
 * (`canTile`), it gets the whole area and the tiles are put away, as a chat
 * picked in the sidebar does: one of them brings them back. A tile that is
 * already a new chat is focused instead. Otherwise in the focused pane.
 */
export function openNew(canTile = false): void {
  const now = current();
  if (!canTile || now === null || panes.peek().some((p) => p.r.name === 'new')) return show(NEW);
  keepSplit(now);
  alone(NEW);
}

/**
 * A chat that was just started from a new-chat pane: that pane becomes it,
 * whichever pane is focused by now.
 */
export function openStarted(id: string): void {
  const list = panes.peek();
  const at = list.find((p) => p.r.name === 'new');
  if (!at || list.some((p) => p.r.name === 'session' && p.r.id === id)) return openChat(id);
  commit(withRoute(layout.peek(), at.k, { name: 'session', id }), at.k);
}

/**
 * A new chat (or `r`) in a tile of its own on the focused tile's `side`: right
 * splits it side by side, bottom stacks the two. With every pane taken, nothing.
 */
export function openSplit(side: 'right' | 'bottom', r: Route = NEW): void {
  const list = panes.peek();
  const at = list.find((p) => same(p.r, r));
  if (at) return commit(layout.peek(), at.k);
  const f = focusKey();
  if (f === undefined || list.length >= MAX_PANES) return;
  splitPane(f, side, r);
}

/** A new pane for `r`: pane `k` splits, the new one on its `side`. */
function splitPane(k: number, side: Side, r: Route): void {
  // New tiles: the ones put away are forgotten.
  keepSplit(null);
  const p = pane(r);
  commit(splitLeaf(layout.peek(), byKey(k), side, p), p.k);
}

/**
 * Beside the others, in a pane of its own: the pane at index `after` (or the
 * focused pane) splits in two, side by side, or stacked when side by side would
 * be too narrow. With every pane taken, it replaces the focused one.
 */
export function openBeside(r: Route, after = focused.peek()): void {
  const list = panes.peek();
  const at = list.find((p) => same(p.r, r));
  if (at) return commit(layout.peek(), at.k);
  if (list.length >= MAX_PANES) return show(r);
  const i = list[after] ? after : focused.peek();
  const p = list[i];
  if (!p) return show(r);
  splitPane(p.k, besideSide(layoutOf(layout.peek()).tiles[i] ?? { x: 0, y: 0, w: 1, h: 1 }), r);
}

/** A chat's Changes or document in a tile beside the chat (or the focused tile, without it on screen). */
export function openBesideChat(r: Route): void {
  const chat = panes.peek().findIndex((p) => p.r.name === 'session' && p.r.id === routeSession(r));
  openBeside(r, chat >= 0 ? chat : focused.peek());
}

/**
 * A side chat: in a pane of its own right after its parent's. With every pane
 * taken, in a neighbour's place, never the parent's. Without the parent on
 * screen, in the focused pane.
 */
export function openSide(id: string, parentId: string): void {
  const r: Route = { name: 'session', id };
  const list = panes.peek();
  const at = list.find((p) => same(p.r, r));
  if (at) return commit(layout.peek(), at.k);
  const parent = list.findIndex((p) => p.r.name === 'session' && p.r.id === parentId);
  if (parent < 0) return show(r);
  if (list.length < MAX_PANES) return openBeside(r, parent);
  openIn(parent + 1 < list.length ? parent + 1 : parent - 1, r);
}

/** In the pane at `index`, in place of what it shows (or the pane that already shows it). */
function openIn(index: number, r: Route): void {
  const list = panes.peek();
  const at = list.find((p) => same(p.r, r));
  if (at) return commit(layout.peek(), at.k);
  const p = list[index];
  if (p) commit(withRoute(layout.peek(), p.k, r), p.k);
}

/**
 * A chat dragged from the sidebar and dropped on pane `k`: at an edge (`zone`), the pane
 * splits and it takes that half; in the middle, it takes the pane's place. A chat
 * already in a tile moves there instead (in the middle, the two swap).
 */
export function dropOn(k: number, zone: Zone, r: Route): void {
  const list = panes.peek();
  const target = list.find(byKey(k));
  if (!target) return;
  const there = list.find((p) => same(p.r, r));
  if (there?.k === k) return commit(layout.peek(), k);
  if (zone === 'center') {
    const t = withRoute(layout.peek(), k, r);
    return commit(there ? withRoute(t, there.k, target.r) : t, k);
  }
  if (!there) {
    if (list.length >= MAX_PANES) return commit(withRoute(layout.peek(), k, r), k);
    return splitPane(k, zone, r);
  }
  const rest = removeLeaf(layout.peek(), byKey(there.k)).tree;
  if (!rest) return;
  keepSplit(null);
  commit(splitLeaf(rest, byKey(k), zone, there), there.k);
}

/** The line of the split at `path` moved, while it is dragged (`keepLayout` once let go). */
export function resizeSplit(path: string, at: number, size: number): void {
  layout.value = moveSplit(layout.peek(), path, at, size);
}

/** Where the lines were left, kept for next time. */
export function keepLayout(): void {
  saveLayout();
}

/** The tiles of a line evened out (a double-click on it). */
export function evenTiles(path: string): void {
  layout.value = evenSplit(layout.peek(), path);
  saveLayout();
}

export function focusPane(k: number): void {
  if (k !== focusKey() && panes.peek().some(byKey(k))) commit(layout.peek(), k);
}

/** Pane `k` closed: the tile beside it takes its room. */
export function closePane(k: number): void {
  const list = panes.peek();
  if (!list.some(byKey(k))) return;
  if (list.length === 1) return commit({ leaf: { k, r: NEW } }, k);
  const { tree, heir } = removeLeaf(layout.peek(), byKey(k));
  const f = focusKey();
  commit(tree, f === k ? heir?.k : f);
}

/** A chat that is gone (deleted, archived): its pane closes, or the only pane goes to a new chat. */
export function closeSession(id: string): void {
  // Its Changes and documents go with it.
  const gone = (r: Route): boolean => routeSession(r) === id;
  for (const p of panes.peek().filter((x) => gone(x.r))) closePane(p.k);
  const saved = savedSplit.peek();
  if (saved && leaves(saved.tree).some(gone)) {
    const tree = removeLeaf(saved.tree, gone).tree;
    keepSplit(tree && leaves(tree).length > 1 ? { tree } : null);
  }
}

/** Every session that has a pane. */
export const openIds = computed(
  () => new Set(panes.value.flatMap((p) => (p.r.name === 'session' ? [p.r.id] : []))),
);
