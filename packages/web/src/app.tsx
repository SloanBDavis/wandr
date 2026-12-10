import type { JSX } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { mode, unpair } from './lib/boot';
import {
  MAX_PANES,
  closePane,
  dropOn,
  evenTiles,
  focusPane,
  focused,
  keepLayout,
  layout,
  panes,
  resizeSplit,
  type Pane,
} from './lib/nav';
import { conn, sessionById, sessionsLoaded } from './lib/state';
import { area, layoutOf, part, zoneAt, type Divider, type Tile, type Zone } from './lib/tiles';
import { ChatScreen } from './screens/chat/chat';
import { ModPaneScreen } from './screens/mod-pane';
import { PairScreen } from './screens/pair';
import { LoadingScreen } from './screens/placeholder';
import { useShortcuts } from './screens/shortcuts';
import { Sidebar } from './screens/sidebar';
import { PaneContext, SESSION_DRAG, Shell, wide } from './ui/drawer';
import { lazy } from './ui/lazy';
import { OverlayHost } from './ui/overlay';

export const TerminalScreen = lazy(() => import('./screens/terminal'), LoadingScreen);
const BrowserScreen = lazy(() => import('./screens/browser'), LoadingScreen);
const ToolPane = lazy(() => import('./screens/tool-pane'), LoadingScreen);

function PaneBody({ p, top }: { p: Pane; top: boolean }): JSX.Element {
  const r = p.r;
  const s = r.name === 'session' ? sessionById(r.id) : undefined;
  const gone = r.name === 'session' && !s && sessionsLoaded.value;
  // A chat that is no longer on the host (deleted elsewhere): its pane closes (the only pane: a new chat).
  useEffect(() => {
    if (gone) closePane(p.k);
  }, [gone, p.k]);
  // A chat's Changes or document, in a tile of its own.
  if (r.name === 'changes' || r.name === 'doc') return <ToolPane k={p.k} r={r} />;
  if (r.name === 'session' && !s) return <LoadingScreen />;
  if (s?.kind === 'terminal') return <TerminalScreen sessionId={s.id} top={top} />;
  // Its own panel per browser: what one shows (its view, its trail) is not the next one's.
  if (s?.kind === 'browser') return <BrowserScreen key={s.id} sessionId={s.id} top={top} />;
  if (s?.kind === 'pane') return <ModPaneScreen key={s.id} s={s} />;
  return <ChatScreen session={s} />;
}

/** A chat from the sidebar, dragged over the main area on a wide screen. */
const carriesChat = (e: DragEvent): boolean =>
  wide.peek() && e.dataTransfer?.types.includes(SESSION_DRAG) === true;

/** Where a dragged chat would land: on which pane, where in it, and the part of the area it would take. */
interface Landing {
  k: number;
  index: number;
  zone: Zone;
  tile: Tile;
}

const FULL: Tile = { x: 0, y: 0, w: 1, h: 1 };

/**
 * The pane under the pointer and where in it: near an edge, the pane splits and the chat
 * takes that half; in the middle (or with every pane taken), it takes the pane's place.
 */
function landing(e: DragEvent): Landing | null {
  if (!carriesChat(e) || !(e.currentTarget instanceof HTMLElement)) return null;
  const box = e.currentTarget.getBoundingClientRect();
  const x = (e.clientX - box.left) / box.width;
  const y = (e.clientY - box.top) / box.height;
  const list = panes.peek();
  const { tiles } = layoutOf(layout.peek());
  const index = tiles.findIndex((t) => x >= t.x && x < t.x + t.w && y >= t.y && y < t.y + t.h);
  const t = tiles[index];
  const p = list[index];
  if (!t || !p) return null;
  const zone = list.length >= MAX_PANES ? 'center' : zoneAt((x - t.x) / t.w, (y - t.y) / t.h);
  return { k: p.k, index, zone, tile: part(t, zone) };
}

/** A line between tiles: drag it to give one side more room (kept), double-click to even them. */
function TileDivider({
  d,
  areaRef,
}: {
  d: Divider;
  areaRef: { current: HTMLDivElement | null };
}): JSX.Element {
  const vertical = d.dir === 'v';
  /** The split's part of the area, in points, the way the line moves. */
  const size = (box: DOMRect): number => (vertical ? d.box.w * box.width : d.box.h * box.height);
  const move = (e: PointerEvent): void => {
    const box = areaRef.current?.getBoundingClientRect();
    if (!box) return;
    const at = vertical
      ? ((e.clientX - box.left) / box.width - d.box.x) / d.box.w
      : ((e.clientY - box.top) / box.height - d.box.y) / d.box.h;
    resizeSplit(d.path, at, size(box));
  };
  const nudge = (by: number): void => {
    const box = areaRef.current?.getBoundingClientRect();
    if (!box) return;
    resizeSplit(d.path, d.at + by / Math.max(1, size(box)), size(box));
    keepLayout();
  };
  return (
    <button
      type="button"
      class={`tile-divider ${d.dir}`}
      aria-label={vertical ? 'Resize the chats on either side' : 'Resize the chats above and below'}
      data-testid="tile-divider"
      data-split={d.path || 'root'}
      style={
        vertical
          ? {
              left: `${(d.box.x + d.at * d.box.w) * 100}%`,
              top: `${d.box.y * 100}%`,
              height: `${d.box.h * 100}%`,
            }
          : {
              top: `${(d.box.y + d.at * d.box.h) * 100}%`,
              left: `${d.box.x * 100}%`,
              width: `${d.box.w * 100}%`,
            }
      }
      onPointerDown={(e) => {
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        e.currentTarget.classList.add('dragging');
        areaRef.current?.classList.add('resizing');
      }}
      onPointerMove={(e) => {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) move(e);
      }}
      onPointerUp={(e) => {
        e.currentTarget.classList.remove('dragging');
        areaRef.current?.classList.remove('resizing');
        keepLayout();
      }}
      onDblClick={() => evenTiles(d.path)}
      onKeyDown={(e) => {
        const back = vertical ? 'ArrowLeft' : 'ArrowUp';
        const on = vertical ? 'ArrowRight' : 'ArrowDown';
        if (e.key !== back && e.key !== on) return;
        e.preventDefault();
        nudge(e.key === back ? -24 : 24);
      }}
    />
  );
}

/**
 * The main area: the focused pane, or on a wide screen every pane as a tile,
 * laid out as the user split them, with a line per split that resizes it. A
 * chat dragged from the sidebar over a tile splits it at the edge it is near
 * or takes its place in the middle, as the highlight shows.
 */
function Main(): JSX.Element {
  const all = panes.value;
  const f = focused.value;
  const shown = wide.value ? all : all.filter((_, i) => i === f);
  const tiled = shown.length > 1;
  const [drop, setDrop] = useState<Landing | null>(null);
  const areaRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = areaRef.current;
    if (!el) return undefined;
    const measure = (): void => {
      area.value = { w: el.clientWidth, h: el.clientHeight };
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const geo = tiled ? layoutOf(layout.value) : { tiles: [FULL], dividers: [] };

  return (
    <div
      ref={areaRef}
      class={`panes ${tiled ? 'tiled' : ''}`}
      data-testid="panes"
      data-panes={shown.length}
      onDragOver={(e) => {
        const to = landing(e);
        if (!to) return;
        e.preventDefault();
        if (drop?.k !== to.k || drop.zone !== to.zone || drop.index !== to.index) setDrop(to);
      }}
      onDragLeave={(e) => {
        if (!(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget)) setDrop(null);
      }}
      onDrop={(e) => {
        const to = landing(e);
        const id = e.dataTransfer?.getData(SESSION_DRAG);
        setDrop(null);
        if (!to || !id) return;
        e.preventDefault();
        dropOn(to.k, to.zone, { name: 'session', id });
      }}
    >
      {shown.map((p, i) => {
        const isFocused = all[f]?.k === p.k;
        const t = geo.tiles[i] ?? FULL;
        return (
          <section
            key={p.k}
            class={`pane ${isFocused ? 'focused' : ''} ${t.x > 0.001 ? 'edge-left' : ''} ${t.y > 0.001 ? 'edge-top' : ''}`}
            aria-label={tiled ? `Pane ${all.indexOf(p) + 1} of ${all.length}` : undefined}
            data-testid="pane"
            data-focused={isFocused}
            style={{
              left: `${t.x * 100}%`,
              top: `${t.y * 100}%`,
              width: `${t.w * 100}%`,
              height: `${t.h * 100}%`,
            }}
            onPointerDownCapture={() => focusPane(p.k)}
            onFocusCapture={() => focusPane(p.k)}
          >
            <PaneContext.Provider value={p.k}>
              <PaneBody p={p} top={isFocused} />
            </PaneContext.Provider>
          </section>
        );
      })}
      {geo.dividers.map((d) => (
        <TileDivider key={d.path} d={d} areaRef={areaRef} />
      ))}
      {drop && (
        <div
          class="pane-drop"
          aria-hidden="true"
          data-testid="pane-drop"
          data-zone={drop.zone}
          data-pane={drop.index}
          style={{
            left: `${drop.tile.x * 100}%`,
            top: `${drop.tile.y * 100}%`,
            width: `${drop.tile.w * 100}%`,
            height: `${drop.tile.h * 100}%`,
          }}
        />
      )}
    </div>
  );
}

export function App(): JSX.Element {
  useShortcuts();
  const status = conn.value.status;
  useEffect(() => {
    if (status === 'unauthorized')
      unpair('This device was unpaired from the host. Pair it again to continue.');
  }, [status]);

  return (
    <>
      {mode.value === 'app' ? (
        <Shell sidebar={<Sidebar />}>
          <Main />
        </Shell>
      ) : (
        <PairScreen />
      )}
      <OverlayHost />
    </>
  );
}
