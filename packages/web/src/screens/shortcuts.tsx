import type { JSX } from 'preact';
import { useEffect } from 'preact/hooks';
import type { SessionInfo } from '@wandr/protocol';
import '../styles/tiles.css';
import { archiveSession, copyLastResponse, deleteSession, renameSession } from '../lib/actions';
import { focusedBrowser } from '../lib/browser-controls';
import { openBrowser, openTerminal } from '../lib/harness';
import {
  ALT,
  CTRL,
  MOD,
  SHIFT,
  combo,
  composing,
  isMac,
  isTextField,
  isTyping,
  keyOf,
  plain,
  withMod,
} from '../lib/keys';
import {
  MAX_PANES,
  closePane,
  focusPane,
  focused,
  openBeside,
  openBesideChat,
  openChat,
  openNew,
  openSplit,
  panes,
  route,
} from '../lib/nav';
import { canSideChat, startSideChat } from '../lib/side';
import { sessions } from '../lib/state';
import { closeDrawer, openDrawer, sidebarHidden, toggleSidebar, wide } from '../ui/drawer';
import { GlassButton } from '../ui/glass';
import type { IconName } from '../ui/icons';
import { openMenu, openSheet, overlayOpen, type MenuItem } from '../ui/overlay';
import { openComputer } from './sidebar';

/**
 * Keyboard shortcuts: one table, read both by the key handler and by the list the
 * app shows (⌘/). What a shortcut does in "the chat" is done to the focused tile, by
 * pressing its own control, so a key and a click behave the same. The Mac app's menu
 * runs the same commands (`window.wandrCommand`, see Mac/WebShell.swift).
 */

type Group =
  | 'General'
  | 'Chats'
  | 'In a chat'
  | 'In a browser'
  | 'Tiles'
  | 'Approvals and questions'
  | 'Lists and menus';

interface Shortcut {
  group: Group;
  /** How it reads in the list, e.g. ['⌘', 'K']. */
  keys: string[];
  label: string;
  /** The command it runs (also reachable from the Mac app's menu). */
  command?: Command;
  /** Whether this key press is it. Absent: only listed (handled where it applies). */
  match?: (e: KeyboardEvent) => boolean;
  /** Also while typing in a field (keys with ⌘ are; bare keys are text). */
  whileTyping?: boolean;
}

// ------------------------------------------------------------ commands

/** Where "the chat" is: the focused tile, else the page. */
function paneRoot(): ParentNode {
  return document.querySelector('.pane.focused') ?? document;
}

/** Presses a control of the focused tile by its test id; false when it is not there. */
function press(testid: string): boolean {
  const el = paneRoot().querySelector<HTMLElement>(`[data-testid="${testid}"]`);
  if (!el || el.hasAttribute('disabled') || el.offsetParent === null) return false;
  el.click();
  return true;
}

function currentSession(): SessionInfo | undefined {
  const r = route.peek();
  return r.name === 'session' ? sessions.peek().find((s) => s.id === r.id) : undefined;
}

/** The chats in the order the sidebar lists them. */
function sidebarIds(): string[] {
  return [
    ...document.querySelectorAll<HTMLElement>('[data-testid="sidebar-list"] [data-testid="session-row"]'),
  ]
    .map((el) => el.dataset['sessionId'])
    .filter((id): id is string => id !== undefined);
}

function openListed(id: string | undefined): void {
  if (id === undefined) return;
  document
    .querySelector<HTMLElement>(`[data-testid="sidebar-list"] [data-session-id="${CSS.escape(id)}"]`)
    ?.click();
}

function stepChat(by: 1 | -1): void {
  const ids = sidebarIds();
  if (ids.length === 0) return;
  const cur = currentSession()?.id;
  const at = cur === undefined ? -1 : ids.indexOf(cur);
  openListed(ids[at < 0 ? (by > 0 ? 0 : ids.length - 1) : (at + by + ids.length) % ids.length]);
}

/** The focused tile's terminal, ready to type in (xterm takes keys through its hidden field). */
function focusTerminal(): boolean {
  const el = paneRoot().querySelector<HTMLTextAreaElement>('.xterm-helper-textarea');
  el?.focus();
  return el !== null;
}

function focusComposer(): void {
  closeDrawer();
  // A browser's "message box" is its address; a terminal's, the terminal.
  const browser = focusedBrowser();
  if (browser) return browser.focusAddress();
  if (focusTerminal()) return;
  const el = paneRoot().querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]');
  el?.focus();
}

/**
 * The chats' search field, with `text` typed in it when given. The sidebar is shown
 * first when it is put away (⌘B) or is a closed drawer: hidden, its field cannot take focus.
 */
export function focusSearch(text?: string): void {
  const shown = wide.peek() && !sidebarHidden.peek();
  if (!wide.peek()) openDrawer();
  else if (!shown) toggleSidebar();
  const go = (): void => {
    const el = document.querySelector<HTMLInputElement>('[data-testid="search-input"]');
    if (!el) return;
    el.focus();
    if (text !== undefined) {
      el.value = text;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
    el.select();
  };
  // Shown on the next render: no longer inert by the next frame.
  if (shown) go();
  else requestAnimationFrame(go);
}

function stepTile(by: 1 | -1): void {
  const list = panes.peek();
  if (list.length < 2) return;
  const next = list[(focused.peek() + by + list.length) % list.length];
  if (next) focusPane(next.k);
  // The new tile's message box, ready to type (a terminal: the terminal; a browser's
  // page: to scroll and read; anything else: its first control).
  requestAnimationFrame(() => {
    const browser = focusedBrowser();
    if (browser) return browser.focusPage();
    if (focusTerminal()) return;
    const root = paneRoot();
    if (root.querySelector('[data-testid="composer-input"]')) return focusComposer();
    if (root instanceof HTMLElement && !root.contains(document.activeElement))
      root
        .querySelector<HTMLElement>('button, [href], input, textarea, [tabindex]:not([tabindex="-1"])')
        ?.focus();
  });
}

/**
 * Where a terminal or browser opened from the keyboard goes: beside the focused tile on a
 * wide screen (room allowing), else in its place; a new-chat tile becomes it.
 */
function placeTool(id: string): void {
  const p = panes.peek()[focused.peek()];
  if (wide.peek() && p && p.r.name !== 'new' && panes.peek().length < MAX_PANES)
    openBeside({ name: 'session', id });
  else openChat(id);
}

/** The bar's pickers, in their order: agent, model, thinking level, permissions, folder. */
export const PICKERS = [
  'composer-harness',
  'composer-model',
  'composer-effort',
  'composer-mode',
  'composer-folder',
];

/** A chat's Changes: in a tile beside it on a wide screen, else in a sheet. */
export function openChanges(sessionId: string): void {
  if (wide.peek()) openBesideChat({ name: 'changes', id: sessionId });
  else void import('./chat/changes-sheet').then((m) => m.openChangesSheet(sessionId));
}

export const COMMANDS = {
  newChat: (): void => {
    openNew(wide.peek());
    closeDrawer();
    requestAnimationFrame(focusComposer);
  },
  palette: (): void => {
    void import('./command-palette').then((m) => m.openPalette());
  },
  search: (): void => focusSearch(),
  shortcuts: (): void => openShortcuts(),
  toggleSidebar,
  thisComputer: (): void => openComputer(),
  newTerminal: (): void => {
    const s = currentSession();
    // In the focused chat's folder, on its computer; else where a new chat would start.
    if (s?.cwd) void openTerminal(s.cwd, { machine: s.machine?.id ?? null, show: placeTool, pick: false });
    else void openTerminal(undefined, { show: placeTool });
  },
  newBrowser: (): void => {
    void openBrowser(undefined, placeTool);
  },
  previousChat: (): void => stepChat(-1),
  nextChat: (): void => stepChat(1),
  rename: (): void => {
    const s = currentSession();
    if (s) void renameSession(s);
  },
  archive: (): void => {
    const s = currentSession();
    if (s) void archiveSession(s);
  },
  delete: (): void => {
    const s = currentSession();
    if (s) void deleteSession(s);
  },
  copyLastResponse: (): void => {
    const s = currentSession();
    if (s) void copyLastResponse(s.id);
  },
  changes: (): void => {
    const s = currentSession();
    if (s?.kind === 'agent') openChanges(s.id);
  },
  focusComposer,
  stop: (): void => {
    press('composer-stop');
  },
  attach: (): void => {
    press('composer-attach');
  },
  newChatBeside: (): void => {
    if (wide.peek() && panes.peek().length < MAX_PANES) openBeside({ name: 'new' });
  },
  splitRight: (): void => {
    if (wide.peek()) openSplit('right');
  },
  splitDown: (): void => {
    if (wide.peek()) openSplit('bottom');
  },
  sideChat: (): void => {
    const s = currentSession();
    if (canSideChat(s)) void startSideChat(s);
  },
  closeTile: (): void => {
    const p = panes.peek()[focused.peek()];
    if (wide.peek() && p && panes.peek().length > 1) closePane(p.k);
  },
  previousTile: (): void => stepTile(-1),
  nextTile: (): void => stepTile(1),
  // The focused tile's browser; false when it is not one (the Mac app's Reload then reloads the app).
  browserReload: (): boolean => {
    const b = focusedBrowser();
    b?.reload();
    return b !== undefined;
  },
  browserBack: (): boolean => {
    const b = focusedBrowser();
    b?.back();
    return b !== undefined;
  },
  browserForward: (): boolean => {
    const b = focusedBrowser();
    b?.forward();
    return b !== undefined;
  },
} as const;

export type Command = keyof typeof COMMANDS;

const isCommand = (name: string): name is Command => Object.hasOwn(COMMANDS, name);

/** Commands whose key is text in a text field (⌘⌫ deletes a line there): not run by it while typing. */
const notWhileTyping = (name: Command): boolean =>
  SHORTCUTS.some((s) => s.command === name && s.match !== undefined && s.whileTyping !== true);

/**
 * Runs a command by name (the Mac app's menu calls this): false when it had nothing to do
 * it to. `key`: the menu ran it for its key, not a click (the app tells the two apart).
 */
export function runCommand(name: string, how: { key?: boolean } = {}): boolean {
  if (!isCommand(name)) return false;
  // A sheet, menu or dialog has the keyboard and the screen: what is behind it waits (no
  // second sheet over it, no tile changed under it). Taken, all the same: the menu's Reload
  // does not reload the whole app from under it either.
  if (overlayOpen()) return true;
  // The menu takes its keys before the page does: one that is text in a field stays text there.
  if (how.key === true && notWhileTyping(name) && isTextField(document.activeElement)) return false;
  const r: unknown = COMMANDS[name]();
  return r !== false;
}

declare global {
  interface Window {
    /** For the Mac app's menu (Mac/WebShell.swift). */
    wandrCommand?: (name: string, how?: { key?: boolean }) => boolean;
  }
}

// ------------------------------------------------------------ approvals

/** The pending approval's buttons in the order they are numbered: Allow, Always allow, Deny. */
export function approvalButtons(card: ParentNode): HTMLElement[] {
  return ['permission-allow', 'permission-allow-always', 'permission-deny']
    .map((id) => card.querySelector<HTMLElement>(`[data-testid="${id}"]`))
    .filter((b): b is HTMLElement => b !== null);
}

/**
 * 1, 2, 3…: answers the approval or the question waiting in the focused tile. With
 * several waiting, the oldest: the one the bar above the message box offers.
 */
function answerByNumber(n: number): boolean {
  const root = paneRoot();
  const perm = root.querySelector<HTMLElement>('[data-testid="chat-item-permission"][data-status="pending"]');
  if (perm) {
    const b = approvalButtons(perm)[n - 1];
    b?.click();
    return b !== undefined;
  }
  const q = root.querySelector<HTMLElement>('[data-testid="chat-item-question"][data-status="pending"]');
  if (q) {
    const opt = [...q.querySelectorAll<HTMLElement>('[data-testid="question-option"]')][n - 1];
    opt?.click();
    return opt !== undefined;
  }
  return false;
}

// ------------------------------------------------------------ the table

const key = (e: KeyboardEvent, k: string): boolean => keyOf(e).toLowerCase() === k;

/** ⌃tab (⌃⇧tab when `back`), as on a Mac as elsewhere. */
const ctrlTab = (e: KeyboardEvent, back: boolean): boolean =>
  e.ctrlKey && !e.metaKey && !e.altKey && e.shiftKey === back && e.key === 'Tab';

export const SHORTCUTS: Shortcut[] = [
  {
    group: 'General',
    keys: [MOD, 'N'],
    label: 'New chat',
    command: 'newChat',
    match: (e) => withMod(e) && key(e, 'n'),
    whileTyping: true,
  },
  {
    group: 'General',
    keys: [MOD, 'K'],
    label: 'Go to a chat or command',
    command: 'palette',
    match: (e) => withMod(e) && key(e, 'k'),
    whileTyping: true,
  },
  {
    group: 'General',
    keys: [CTRL, '`'],
    label: 'New terminal',
    command: 'newTerminal',
    // The Control key on a Mac too: ⌘` moves between the app's windows.
    match: (e) => e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && e.code === 'Backquote',
    whileTyping: true,
  },
  {
    group: 'General',
    keys: [MOD, SHIFT, 'B'],
    label: 'New browser',
    command: 'newBrowser',
    match: (e) => withMod(e, { shift: true }) && key(e, 'b'),
    whileTyping: true,
  },
  {
    group: 'General',
    keys: [MOD, 'B'],
    label: 'Show or hide the chats',
    command: 'toggleSidebar',
    match: (e) => withMod(e) && key(e, 'b'),
    whileTyping: true,
  },
  {
    group: 'General',
    keys: [MOD, ','],
    label: 'This computer',
    command: 'thisComputer',
    match: (e) => withMod(e) && e.key === ',',
    whileTyping: true,
  },
  {
    group: 'General',
    keys: [MOD, '/'],
    label: 'Keyboard shortcuts',
    command: 'shortcuts',
    match: (e) => withMod(e) && (e.key === '/' || e.code === 'Slash'),
    whileTyping: true,
  },

  // ⌥⌘, not ⌥ alone: ⌥↑ ⌥↓ move by paragraph in the message box.
  {
    group: 'Chats',
    keys: [ALT, MOD, '↑'],
    label: `Previous chat (or ${combo(CTRL, SHIFT, 'tab')})`,
    command: 'previousChat',
    match: (e) => (withMod(e, { alt: true }) && e.key === 'ArrowUp') || ctrlTab(e, true),
    whileTyping: true,
  },
  {
    group: 'Chats',
    keys: [ALT, MOD, '↓'],
    label: `Next chat (or ${combo(CTRL, 'tab')})`,
    command: 'nextChat',
    match: (e) => (withMod(e, { alt: true }) && e.key === 'ArrowDown') || ctrlTab(e, false),
    whileTyping: true,
  },
  { group: 'Chats', keys: [MOD, '1–9'], label: 'Chat 1 to 9 in the list' },
  {
    group: 'Chats',
    keys: [MOD, SHIFT, 'R'],
    label: 'Rename the chat',
    command: 'rename',
    match: (e) => (withMod(e, { shift: true }) && key(e, 'r')) || (plain(e) && e.key === 'F2'),
    whileTyping: true,
  },
  {
    group: 'Chats',
    keys: [MOD, SHIFT, 'A'],
    label: 'Archive the chat',
    command: 'archive',
    match: (e) => withMod(e, { shift: true }) && key(e, 'a'),
    whileTyping: true,
  },
  // ⇧⌘⌫, not ⌘⌫: that deletes to the start of the line in a text field (the Mac app's
  // menu sees a key before the page does). Not while typing either way.
  {
    group: 'Chats',
    keys: [MOD, SHIFT, '⌫'],
    label: 'Delete the chat',
    command: 'delete',
    match: (e) => withMod(e, { shift: true }) && e.key === 'Backspace',
  },
  {
    group: 'Chats',
    keys: [MOD, SHIFT, 'C'],
    label: 'Copy the last response',
    command: 'copyLastResponse',
    match: (e) => withMod(e, { shift: true }) && key(e, 'c'),
    whileTyping: true,
  },
  { group: 'Chats', keys: [MOD, 'K'], label: "The chat's Changes, its model, its agent…" },

  {
    group: 'In a chat',
    keys: [MOD, 'L'],
    label: 'Go to the message box',
    command: 'focusComposer',
    match: (e) => withMod(e) && key(e, 'l'),
    whileTyping: true,
  },
  { group: 'In a chat', keys: ['⏎'], label: 'Send (⇧⏎ for a new line)' },
  { group: 'In a chat', keys: [MOD, '⏎'], label: 'Send, also where ⏎ is a new line' },
  {
    group: 'In a chat',
    keys: [MOD, '.'],
    label: 'Stop the agent',
    command: 'stop',
    match: (e) => withMod(e) && e.key === '.',
    whileTyping: true,
  },
  {
    group: 'In a chat',
    keys: [MOD, 'O'],
    label: 'Attach photos or files',
    command: 'attach',
    match: (e) => withMod(e) && key(e, 'o'),
    whileTyping: true,
  },
  { group: 'In a chat', keys: ['/'], label: 'Commands, in the message box' },
  { group: 'In a chat', keys: [ALT, MOD, '1–5'], label: 'Agent, model, thinking, permissions, folder' },
  { group: 'In a chat', keys: ['esc'], label: 'Leave the message box' },

  { group: 'In a browser', keys: [MOD, 'L'], label: 'Go to the address' },
  {
    group: 'In a browser',
    keys: [MOD, 'R'],
    label: 'Reload the page',
    command: 'browserReload',
    match: (e) => withMod(e) && key(e, 'r') && focusedBrowser() !== undefined,
    whileTyping: true,
  },
  {
    group: 'In a browser',
    keys: [MOD, '['],
    label: 'Back',
    command: 'browserBack',
    match: (e) => withMod(e) && (e.key === '[' || e.code === 'BracketLeft') && focusedBrowser() !== undefined,
    whileTyping: true,
  },
  {
    group: 'In a browser',
    keys: [MOD, ']'],
    label: 'Forward',
    command: 'browserForward',
    match: (e) =>
      withMod(e) && (e.key === ']' || e.code === 'BracketRight') && focusedBrowser() !== undefined,
    whileTyping: true,
  },

  {
    group: 'Tiles',
    keys: [MOD, 'D'],
    label: 'New chat beside this one',
    command: 'newChatBeside',
    match: (e) => withMod(e) && key(e, 'd'),
    whileTyping: true,
  },
  {
    group: 'Tiles',
    keys: [MOD, '\\'],
    label: 'New chat to the right',
    command: 'splitRight',
    match: (e) => withMod(e) && (e.code === 'Backslash' || e.key === '\\'),
    whileTyping: true,
  },
  {
    group: 'Tiles',
    keys: [ALT, MOD, '\\'],
    label: 'New chat below',
    command: 'splitDown',
    match: (e) => withMod(e, { alt: true }) && e.code === 'Backslash',
    whileTyping: true,
  },
  {
    group: 'Tiles',
    keys: [MOD, SHIFT, 'D'],
    label: 'Side chat beside this one (or /btw)',
    command: 'sideChat',
    match: (e) => withMod(e, { shift: true }) && key(e, 'd'),
    whileTyping: true,
  },
  {
    group: 'Tiles',
    keys: [ALT, MOD, 'W'],
    label: 'Close this tile',
    command: 'closeTile',
    match: (e) => withMod(e, { alt: true }) && key(e, 'w'),
    whileTyping: true,
  },
  {
    group: 'Tiles',
    keys: [ALT, MOD, '←'],
    label: 'Previous tile',
    command: 'previousTile',
    match: (e) => withMod(e, { alt: true }) && e.key === 'ArrowLeft',
    whileTyping: true,
  },
  {
    group: 'Tiles',
    keys: [ALT, MOD, '→'],
    label: 'Next tile',
    command: 'nextTile',
    match: (e) => withMod(e, { alt: true }) && e.key === 'ArrowRight',
    whileTyping: true,
  },

  {
    group: 'Approvals and questions',
    keys: ['1', '2', '3'],
    label: 'Allow, Always allow, Deny (as numbered)',
  },
  { group: 'Approvals and questions', keys: ['1–9'], label: 'Choose an answer to a question' },

  { group: 'Lists and menus', keys: ['↑', '↓'], label: 'Move between chats, items and options' },
  { group: 'Lists and menus', keys: ['⏎'], label: 'Open or choose' },
  { group: 'Lists and menus', keys: [MOD, '⏎'], label: 'Open a chat beside this one' },
  { group: 'Lists and menus', keys: [ALT, 'click'], label: 'Open a chat in this tile, the others kept' },
  { group: 'Lists and menus', keys: [SHIFT, 'F10'], label: "A chat's actions (or the menu key)" },
  { group: 'Lists and menus', keys: ['tab'], label: 'Next control (⇧tab: previous)' },
  { group: 'Lists and menus', keys: ['esc'], label: 'Close' },
];

// ------------------------------------------------------------ right-click

const commandItem = (c: Command, label: string, icon: IconName, testid: string): MenuItem => ({
  label,
  icon,
  testid,
  onSelect: () => void COMMANDS[c](),
});

/** What the focused tile's own menu offers: more tiles, its chat's Changes, closing it. */
function tileItems(): MenuItem[] {
  const n = panes.peek().length;
  const items: MenuItem[] = [];
  if (n < MAX_PANES)
    items.push(
      commandItem('splitRight', 'New chat to the right', 'split', 'menu-split-right'),
      commandItem('splitDown', 'New chat below', 'split', 'menu-split-down'),
    );
  if (currentSession()?.kind === 'agent')
    items.push(commandItem('changes', 'Changes', 'diff', 'menu-changes'));
  if (n > 1) items.push(commandItem('closeTile', 'Close this tile', 'close', 'menu-close-tile'));
  return items;
}

/**
 * Right-click (with a pointer): a code block copies its code, a message its text, a tile's
 * header has the tile's menu. Anywhere else, and over text chosen to copy, a field or a
 * link, the system's own menu.
 */
function onContextMenu(e: MouseEvent): void {
  const t = e.target;
  if (e.defaultPrevented || overlayOpen() || !(t instanceof Element)) return;
  if (document.getSelection()?.isCollapsed === false) return;
  if (t.closest('input, textarea, select, [contenteditable], .xterm, a[href]')) return;
  const at = { x: e.clientX, y: e.clientY };
  const show = (anchor: Element, items: MenuItem[]): void => {
    if (items.length === 0) return;
    e.preventDefault();
    openMenu(anchor, [{ items }], { testid: 'context-menu', at });
  };
  const code = t.closest('.code-block');
  const copyCode = code?.querySelector<HTMLElement>('[data-copy]');
  if (code && copyCode)
    return show(code, [
      { label: 'Copy code', icon: 'copy', onSelect: () => copyCode.click(), testid: 'menu-copy-code' },
    ]);
  const msg = t.closest('[data-testid="chat-item-text"]');
  const copyMsg = msg?.querySelector<HTMLElement>('[data-testid="msg-copy"]');
  if (msg && copyMsg)
    return show(msg, [
      { label: 'Copy message', icon: 'copy', onSelect: () => copyMsg.click(), testid: 'menu-copy-message' },
    ]);
  // The press before it focused the tile (app.tsx): the tile's commands act on it.
  const head = t.closest('.pane .topbar, .pane .browser-bar, .pane .tool-pane-head');
  if (head && wide.peek()) show(head, tileItems());
}

// ------------------------------------------------------------ handler

/**
 * A terminal takes the keys its programs use, and keeps them from the page (Ctrl+L, Ctrl+R…).
 * The app's keys that no program there needs reach the app first: any with ⌘ on a Mac, and
 * elsewhere those with Ctrl and Alt together (between tiles, a new one, closing it).
 */
function onTerminalKey(e: KeyboardEvent): void {
  if (!(e.target instanceof Element) || !e.target.closest('.xterm') || composing(e) || overlayOpen()) return;
  if (isMac ? !e.metaKey : !(e.ctrlKey && e.altKey)) return;
  const s = SHORTCUTS.find((x) => x.command !== undefined && x.whileTyping === true && x.match?.(e) === true);
  if (!s?.command) return;
  e.preventDefault();
  e.stopPropagation();
  COMMANDS[s.command]();
}

function onKey(e: KeyboardEvent): void {
  if (e.defaultPrevented || composing(e)) return;
  // A sheet, menu or dialog has the keyboard (it handles Escape and Tab itself).
  if (overlayOpen()) return;
  const typing = isTyping(e);
  for (const s of SHORTCUTS) {
    if (!s.command || !s.match || (typing && !s.whileTyping) || !s.match(e)) continue;
    e.preventDefault();
    COMMANDS[s.command]();
    return;
  }
  const digit = keyOf(e);
  // ⌘1–9: that chat in the list.
  if (withMod(e) && /^[1-9]$/.test(digit)) {
    e.preventDefault();
    openListed(sidebarIds()[Number(digit) - 1]);
    return;
  }
  // ⌥⌘1–5: the bar's pickers.
  if (withMod(e, { alt: true }) && /^[1-5]$/.test(digit)) {
    e.preventDefault();
    press(PICKERS[Number(digit) - 1] ?? '');
    return;
  }
  if (typing) {
    // Escape leaves the message box (its own uses of Escape come first).
    if (
      e.key === 'Escape' &&
      e.target instanceof HTMLElement &&
      e.target.matches('[data-testid="composer-input"]')
    )
      e.target.blur();
    return;
  }
  // 1, 2, 3…: the approval or question waiting in the chat. One press, one answer: a key
  // held down does not go on to the next request.
  if (plain(e) && !e.repeat && /^[1-9]$/.test(e.key) && answerByNumber(Number(e.key))) e.preventDefault();
}

/** Installs the shortcuts (once, at the app's root). */
export function useShortcuts(): void {
  useEffect(() => {
    addEventListener('keydown', onKey);
    addEventListener('keydown', onTerminalKey, true);
    addEventListener('contextmenu', onContextMenu);
    window.wandrCommand = runCommand;
    return () => {
      removeEventListener('keydown', onKey);
      removeEventListener('keydown', onTerminalKey, true);
      removeEventListener('contextmenu', onContextMenu);
      delete window.wandrCommand;
    };
  }, []);
}

// ------------------------------------------------------------ the list

const GROUPS: Group[] = [
  'General',
  'Chats',
  'In a chat',
  'In a browser',
  'Tiles',
  'Approvals and questions',
  'Lists and menus',
];

function Keys({ keys }: { keys: string[] }): JSX.Element {
  return (
    <span class="kbd-keys">
      {keys.map((k) => (
        <kbd key={k}>{k}</kbd>
      ))}
    </span>
  );
}

export function openShortcuts(): void {
  openSheet(
    (close) => (
      <>
        <div class="sheet-head">
          <span class="glass-btn ghost" aria-hidden="true" />
          <h2>Keyboard shortcuts</h2>
          <GlassButton icon="close" label="Close" iconSize={18} onClick={close} testid="shortcuts-close" />
        </div>
        <div class="sheet-scroll shortcuts" data-testid="shortcuts-list">
          {GROUPS.filter((g) => g !== 'Tiles' || wide.peek()).map((g) => (
            <section class="section" key={g}>
              <h3 class="section-head">{g}</h3>
              <dl class="shortcut-list">
                {SHORTCUTS.filter((s) => s.group === g).map((s) => (
                  <div class="shortcut" key={s.label}>
                    <dt>{s.label}</dt>
                    <dd>
                      <Keys keys={s.keys} />
                    </dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
      </>
    ),
    { testid: 'shortcuts-sheet', label: 'Keyboard shortcuts', large: true },
  );
}
