/**
 * ⌘K: one field to go anywhere. The chats (and, as you type, every past conversation on
 * the computer, as "All chats" finds them) and what can be done here: a new chat,
 * terminal or browser, more tiles, the focused chat's Changes, its agent, model or
 * permissions. In the middle of the window, whether the sidebar is shown or not. Loaded
 * when first opened.
 */
import { Fragment, type JSX } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { ResumableSession, SessionInfo } from '@wandr/protocol';
import '../styles/command-palette.css';
import { openSession } from '../lib/actions';
import { client } from '../lib/client';
import { resumeChat } from '../lib/harness';
import { ALT, MOD, composing, withMod } from '../lib/keys';
import { MAX_PANES, openBeside, openChat, panes, route } from '../lib/nav';
import { canSideChat } from '../lib/side';
import { sessions } from '../lib/state';
import { basename } from '../lib/util';
import { closeDrawer, sidebarHidden, wide } from '../ui/drawer';
import { Glyph, agentGlyph, glyphOf } from '../ui/glyph';
import { Icon, type IconName } from '../ui/icons';
import { openLayer, useLayerFocus } from '../ui/overlay';
import { COMMANDS, PICKERS, SHORTCUTS, type Command } from './shortcuts';

type Group = 'Chats' | 'Commands' | 'All chats';

/** How an entry is chosen: ⏎ opens it, ⌘⏎ beside the focused tile, ⌥⏎ in its place. */
type How = 'open' | 'beside' | 'here';

interface Entry {
  id: string;
  group: Group;
  label: string;
  hint?: string;
  icon?: IconName;
  glyph?: string;
  keys?: string[];
  run: (how: How) => void;
}

const DEBOUNCE_MS = 200;
/** Chats listed before anything is typed (the most recent ones). */
const RECENT = 6;

const currentSession = (): SessionInfo | undefined => {
  const r = route.peek();
  return r.name === 'session' ? sessions.peek().find((s) => s.id === r.id) : undefined;
};

/** A control of the focused tile that is there and can be pressed now. */
function control(testid: string): HTMLElement | null {
  const root = document.querySelector('.pane.focused') ?? document;
  const el = root.querySelector<HTMLElement>(`[data-testid="${testid}"]`);
  return el && !el.hasAttribute('disabled') && el.offsetParent !== null ? el : null;
}

const keysOf = (c: Command): string[] | undefined => SHORTCUTS.find((s) => s.command === c)?.keys;

/** Opens a chat: as the sidebar does, beside the focused tile, or in its place. */
function openChatAs(id: string, how: How): void {
  if (how === 'beside' && wide.peek() && panes.peek().length < MAX_PANES) openBeside({ name: 'session', id });
  else if (how === 'here') openChat(id);
  else openSession(id, wide.peek());
  closeDrawer();
}

/** What can be done now, with the focused tile as it is. */
function commandEntries(): Entry[] {
  const s = currentSession();
  const n = panes.peek().length;
  const tiles = wide.peek();
  const agent = s?.kind === 'agent';
  const list: [Command, string, IconName, boolean][] = [
    ['newChat', 'New chat', 'compose', true],
    ['newTerminal', 'New terminal', 'terminal', true],
    ['newBrowser', 'New browser', 'globe', true],
    ['changes', 'Changes', 'diff', agent],
    ['splitRight', 'New chat to the right', 'split', tiles && n < MAX_PANES],
    ['splitDown', 'New chat below', 'split', tiles && n < MAX_PANES],
    ['sideChat', 'Side chat beside this one', 'split', canSideChat(s)],
    ['stop', 'Stop the agent', 'stop', control('composer-stop') !== null],
    ['attach', 'Attach photos or files', 'photo', control('composer-attach') !== null],
    ['copyLastResponse', 'Copy the last response', 'copy', agent],
    ['rename', 'Rename the chat', 'pencil', s !== undefined],
    ['archive', 'Archive the chat', 'archive', s !== undefined],
    ['delete', 'Delete the chat', 'trash', s !== undefined],
    ['nextTile', 'Next tile', 'forward', tiles && n > 1],
    ['previousTile', 'Previous tile', 'back', tiles && n > 1],
    ['closeTile', 'Close this tile', 'close', tiles && n > 1],
    ['toggleSidebar', tiles && sidebarHidden.peek() ? 'Show the chats' : 'Hide the chats', 'sidebar', tiles],
    ['search', 'Search all chats', 'search', true],
    ['thisComputer', 'Settings', 'gear', true],
    ['shortcuts', 'Keyboard shortcuts', 'keyboard', true],
  ];
  const commands = list
    .filter(([, , , ok]) => ok)
    .map(([c, label, icon]): Entry => ({
      id: `command:${c}`,
      group: 'Commands',
      label,
      icon,
      keys: keysOf(c),
      run: () => void COMMANDS[c](),
    }));
  // The bar's pickers, where the focused chat has them: its menu opens as a click would.
  const pickers = [
    'Change the agent',
    'Change the model',
    'Change the thinking level',
    'Change permissions',
    'Change the folder',
  ];
  const picks = PICKERS.flatMap((testid, i): Entry[] =>
    control(testid)
      ? [
          {
            id: `picker:${testid}`,
            group: 'Commands',
            label: pickers[i] ?? testid,
            icon: 'list',
            keys: [ALT, MOD, String(i + 1)],
            run: () => control(testid)?.click(),
          },
        ]
      : [],
  );
  return [...commands.slice(0, 4), ...picks, ...commands.slice(4)];
}

function chatEntry(s: SessionInfo): Entry {
  return {
    id: `chat:${s.id}`,
    group: 'Chats',
    label: s.title,
    hint: s.kind === 'agent' || s.kind === 'terminal' ? basename(s.cwd) : undefined,
    glyph: glyphOf(s),
    run: (how) => openChatAs(s.id, how),
  };
}

function historyEntry(r: ResumableSession): Entry {
  return {
    id: `history:${r.resumeId}`,
    group: 'All chats',
    label: r.title,
    hint: basename(r.cwd),
    glyph: agentGlyph(r.agent),
    run: (how) => {
      if (r.sessionId) openChatAs(r.sessionId, how);
      else void resumeChat({ agent: r.agent, resumeId: r.resumeId, cwd: r.cwd, title: r.title });
    },
  };
}

/** Every word typed is in the label (or its hint), in any order. */
function matches(e: Entry, words: string[]): boolean {
  const text = `${e.label} ${e.hint ?? ''}`.toLowerCase();
  return words.every((w) => text.includes(w));
}

/** Past conversations on the computer that match `q` (after a pause in typing). */
function useHistory(q: string): ResumableSession[] {
  const [found, setFound] = useState<ResumableSession[]>([]);
  useEffect(() => {
    if (q.length < 2) {
      setFound([]);
      return undefined;
    }
    let live = true;
    const t = setTimeout(() => {
      client
        .rpc({ t: 'history.list', query: { limit: 8, text: q } })
        .then((list) => live && setFound(Array.isArray(list) ? list : []))
        .catch(() => live && setFound([]));
    }, DEBOUNCE_MS);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [q]);
  return found;
}

function Palette({ close, closing }: { close: () => void; closing: boolean }): JSX.Element {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [entered, setEntered] = useState(false);
  const ref = useRef<HTMLDialogElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  // What can be done is what could be done when ⌘K was pressed: the tile behind does not change meanwhile.
  const [commands] = useState(commandEntries);
  const q = query.trim().toLowerCase();
  const words = q.split(/\s+/).filter(Boolean);
  const history = useHistory(query.trim());

  useLayoutEffect(() => {
    const f = requestAnimationFrame(() => setEntered(true));
    return () => cancelAnimationFrame(f);
  }, []);
  useLayerFocus(ref, close, (el) => el.querySelector<HTMLElement>('input'));

  const all = sessions.value.filter((s) => !s.archived).toSorted((a, b) => b.updatedAt - a.updatedAt);
  const chats = (
    words.length === 0 ? all.slice(0, RECENT) : all.filter((s) => matches(chatEntry(s), words))
  ).map(chatEntry);
  const listed = new Set(chats.map((c) => c.id.slice('chat:'.length)));
  const past = words.length === 0 ? [] : history.filter((r) => !r.sessionId || !listed.has(r.sessionId));
  const entries = [...chats, ...commands.filter((c) => matches(c, words)), ...past.map(historyEntry)];
  const at = Math.min(active, Math.max(0, entries.length - 1));
  const activeId = entries[at]?.id;

  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>('[data-active="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [activeId]);

  const choose = (e: Entry | undefined, how: How): void => {
    if (!e) return;
    close();
    e.run(how);
  };

  const onKeyDown = (e: KeyboardEvent): void => {
    if (composing(e)) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const by = e.key === 'ArrowDown' ? 1 : -1;
      if (entries.length > 0) setActive((at + by + entries.length) % entries.length);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      choose(entries[at], e.metaKey || e.ctrlKey ? 'beside' : e.altKey ? 'here' : 'open');
    } else if (withMod(e) && e.code === 'KeyK') {
      // ⌘K again puts it away.
      e.preventDefault();
      close();
    }
  };

  let group: Group | undefined;
  const current = entries[at];
  return (
    <div class={`palette-layer ${closing ? 'out' : entered ? 'in' : 'pre'}`}>
      <div class="palette-backdrop" onClick={close} aria-hidden="true" />
      <dialog
        open
        ref={ref}
        class="palette glass glass-regular"
        aria-modal="true"
        aria-label="Go to a chat or command"
        data-testid="command-palette"
      >
        <label class="palette-field">
          <Icon name="search" size={17} stroke={2.2} />
          <input
            type="text"
            aria-label="Go to a chat or command"
            placeholder="Go to a chat, or do something…"
            autocomplete="off"
            spellcheck={false}
            value={query}
            data-testid="command-palette-input"
            onInput={(e) => {
              setQuery(e.currentTarget.value);
              setActive(0);
            }}
            onKeyDown={onKeyDown}
          />
        </label>
        {/* The keys move a highlight in the list, not the focus: it says which entry ⏎ runs. */}
        <output class="sr-only" aria-live="polite">
          {current ? `${current.label}${current.hint ? `, ${current.hint}` : ''}` : 'Nothing matches'}
        </output>
        <div class="palette-list" ref={listRef} data-testid="command-palette-list">
          {entries.length === 0 && (
            <p class="palette-empty" data-testid="command-palette-empty">
              Nothing matches.
            </p>
          )}
          {entries.map((e, i) => {
            const head = e.group !== group;
            group = e.group;
            return (
              <Fragment key={e.id}>
                {head && <div class="palette-group">{e.group}</div>}
                <button
                  type="button"
                  tabIndex={-1}
                  class={`palette-item ${i === at ? 'active' : ''}`}
                  data-testid="command-palette-item"
                  data-id={e.id}
                  data-active={i === at}
                  onMouseMove={() => i !== at && setActive(i)}
                  onClick={(ev) =>
                    choose(e, ev.metaKey || ev.ctrlKey ? 'beside' : ev.altKey ? 'here' : 'open')
                  }
                >
                  <span class="palette-icon" aria-hidden="true">
                    {e.glyph === undefined ? (
                      <Icon name={e.icon ?? 'forward'} size={16} stroke={2} />
                    ) : (
                      <Glyph kind={e.glyph} size={20} />
                    )}
                  </span>
                  <span class="palette-label">{e.label}</span>
                  {e.hint && <span class="palette-hint">{e.hint}</span>}
                  {e.keys && (
                    <span class="palette-keys">
                      {e.keys.map((k) => (
                        <kbd key={k}>{k}</kbd>
                      ))}
                    </span>
                  )}
                </button>
              </Fragment>
            );
          })}
        </div>
      </dialog>
    </div>
  );
}

/** One at a time: ⌘K pressed twice while this module was still loading opens one. */
let shown = false;

export function openPalette(): void {
  if (shown) return;
  shown = true;
  openLayer(
    (close, closing) => <Palette close={close} closing={closing} />,
    () => {
      shown = false;
    },
  );
}
