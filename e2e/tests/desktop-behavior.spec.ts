/**
 * A computer with a keyboard and a mouse: the command palette (⌘K), tiles made and
 * moved between from the keyboard, a chat's Changes in a tile, right-click menus, and
 * the Mac app's menu commands (`window.wandrCommand`, run for a key or a click) kept
 * from what a dialog or a text field has (screens/shortcuts.tsx, screens/command-palette.tsx).
 */
import { DESKTOP, expect, test, type Phone } from '../lib/fixtures.ts';
import type { Daemon } from '../lib/daemon.ts';
import { record, str } from '../lib/json.ts';
import { call } from '../lib/protocol.ts';
import { newChat, row, send, waitTurn } from '../lib/ui.ts';
import { WsClient } from '../lib/ws.ts';

test.use({ phoneOptions: { ...DESKTOP, deviceScaleFactor: 1 } });

/** The command key the page expects: ⌘ on Apple platforms, Ctrl elsewhere. */
async function mod(phone: Phone): Promise<string> {
  const mac = await phone.page.evaluate(() =>
    /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent),
  );
  return mac ? 'Meta' : 'Control';
}

/** Chats made on the host, one per title, listed in the sidebar: their ids. */
async function chats(phone: Phone, daemon: Daemon, titles: string[]): Promise<string[]> {
  const ws = await WsClient.connect(daemon, await daemon.pairToken());
  const ids: string[] = [];
  for (const title of titles) {
    // oxlint-disable-next-line no-await-in-loop -- in order, so the sidebar lists them the same way every time
    const info = record(
      await call(ws, {
        t: 'session.create',
        params: { kind: 'agent', agent: 'claude', cwd: daemon.project, title },
      }),
    );
    ids.push(str(info, 'id'));
  }
  for (const id of ids) await expect(row(phone, id)).toBeVisible(); // oxlint-disable-line no-await-in-loop
  return ids;
}

const panes = (phone: Phone): ReturnType<Phone['testId']> => phone.testId('pane');
const palette = (phone: Phone): ReturnType<Phone['testId']> => phone.testId('command-palette');

test('⌘K: a palette in the middle of the window, with the chats put away too', async ({ phone, daemon }) => {
  const m = await mod(phone);
  const tag = Date.now().toString(36);
  const [first, second] = await chats(phone, daemon, [`Walrus notes ${tag}`, `Heron plans ${tag}`]);
  await row(phone, first ?? '').click();
  await expect(phone.testId('screen-chat')).toHaveAttribute('data-session-id', first ?? '');

  // The sidebar put away (⌘B): ⌘K still has somewhere to go.
  await phone.testId('composer-input').focus();
  await phone.page.keyboard.press(`${m}+b`);
  await expect(phone.testId('sidebar')).toBeHidden();
  await phone.page.keyboard.press(`${m}+k`);
  await expect(palette(phone)).toBeVisible();
  await expect(phone.testId('command-palette-input')).toBeFocused();
  const box = await palette(phone).boundingBox();
  expect(Math.abs((box?.x ?? 0) + (box?.width ?? 0) / 2 - 640)).toBeLessThan(2);

  // Typed words pick the chat; ⏎ opens it.
  await phone.page.keyboard.type('heron');
  const items = phone.testId('command-palette-item');
  await expect(items.first()).toHaveAttribute('data-id', `chat:${second}`);
  await expect(items.first()).toHaveAttribute('data-active', 'true');
  await phone.page.keyboard.press('Enter');
  await expect(palette(phone)).toHaveCount(0);
  await expect(phone.testId('screen-chat')).toHaveAttribute('data-session-id', second ?? '');

  // Commands too: ↓ moves the highlight, nothing matching says so.
  await phone.page.keyboard.press(`${m}+k`);
  await phone.page.keyboard.type('zzz-nothing');
  await expect(phone.testId('command-palette-empty')).toBeVisible();
  await phone.testId('command-palette-input').fill('chat to the right');
  await expect(items.first()).toHaveAttribute('data-id', 'command:splitRight');
  await phone.page.keyboard.press('Enter');
  await expect(panes(phone)).toHaveCount(2);
  await expect(panes(phone).nth(1)).toHaveAttribute('data-focused', 'true');

  // Search all chats, from the palette: the sidebar comes back for it, the field focused.
  await phone.page.keyboard.press(`${m}+k`);
  await phone.testId('command-palette-input').fill('search all');
  await phone.page.keyboard.press('Enter');
  await expect(phone.testId('sidebar')).toBeVisible();
  await expect(phone.testId('search-input')).toBeFocused();
});

test('tiles from the keyboard: right, below, a terminal, and focus that follows', async ({ phone }) => {
  const m = await mod(phone);
  await newChat(phone, 'claude');
  await send(phone, 'hello tiles');
  await waitTurn(phone, 1);
  await phone.testId('composer-input').focus();

  // ⌘\ a new chat to the right; ⌃` there: that new chat becomes a terminal.
  await phone.page.keyboard.press(`${m}+Backslash`);
  await expect(panes(phone)).toHaveCount(2);
  const [a, b] = await Promise.all([panes(phone).nth(0).boundingBox(), panes(phone).nth(1).boundingBox()]);
  expect(b?.x).toBeGreaterThan((a?.x ?? 0) + 100);
  expect(Math.round(b?.y ?? 0)).toBe(Math.round(a?.y ?? -1));
  await phone.page.keyboard.press('Control+Backquote');
  await expect(panes(phone).nth(1).getByTestId('screen-terminal')).toBeVisible();
  await expect(panes(phone)).toHaveCount(2);

  // ⌥⌘\ a new chat below the focused tile (the terminal).
  await expect(panes(phone).nth(1)).toHaveAttribute('data-focused', 'true');
  await phone.page.keyboard.press(`Alt+${m}+Backslash`);
  await expect(panes(phone)).toHaveCount(3);
  const [right, below] = await Promise.all([
    panes(phone).nth(1).boundingBox(),
    panes(phone).nth(2).boundingBox(),
  ]);
  expect(Math.round(below?.x ?? 0)).toBe(Math.round(right?.x ?? -1));
  expect(below?.y).toBeGreaterThan((right?.y ?? 0) + 100);

  // The focused tile is outlined, whatever it shows.
  const ring = (i: number): Promise<string> =>
    panes(phone)
      .nth(i)
      .evaluate((el) => getComputedStyle(el, '::after').borderTopWidth);
  await expect(panes(phone).nth(2)).toHaveAttribute('data-focused', 'true');
  expect(await ring(2)).not.toBe('0px');
  expect(await ring(0)).toBe('0px');

  // Moving between tiles: the terminal itself, ready to type, then a chat's message box.
  await phone.page.keyboard.press(`Alt+${m}+ArrowLeft`);
  await expect(panes(phone).nth(1)).toHaveAttribute('data-focused', 'true');
  await expect(panes(phone).nth(1).locator('.xterm-helper-textarea')).toBeFocused();
  expect(await ring(1)).not.toBe('0px');
  await phone.page.keyboard.press(`Alt+${m}+ArrowLeft`);
  await expect(panes(phone).nth(0)).toHaveAttribute('data-focused', 'true');
  await expect(panes(phone).nth(0).getByTestId('composer-input')).toBeFocused();
});

test('a key pressed as a new terminal shows: the tile it focuses keeps the focus', async ({ phone }) => {
  const m = await mod(phone);
  await newChat(phone, 'claude');
  await send(phone, 'hello tiles');
  await waitTurn(phone, 1);
  await phone.testId('composer-input').focus();
  // ⌥⌘\ the moment the terminal is on the page, before it has put the keyboard in itself
  // (on a busy machine a key can come first): a new chat below it, focused.
  await phone.page.evaluate((meta) => {
    const seen = new MutationObserver(() => {
      if (!document.querySelector('.pane [data-testid="screen-terminal"]')) return;
      seen.disconnect();
      const init = { key: '\\', code: 'Backslash', altKey: true, bubbles: true, cancelable: true };
      const press = new KeyboardEvent('keydown', { ...init, metaKey: meta, ctrlKey: !meta });
      (document.activeElement ?? document.body).dispatchEvent(press);
    });
    seen.observe(document.body, { subtree: true, childList: true });
  }, m === 'Meta');
  await phone.page.keyboard.press(`${m}+Backslash`);
  await expect(panes(phone)).toHaveCount(2);
  await phone.page.keyboard.press('Control+Backquote');
  await expect(panes(phone)).toHaveCount(3);
  // The terminal ready (its xterm made, in the same step that would focus it): it has not
  // taken the keyboard, nor the tiles' focus, back.
  await expect(panes(phone).nth(1).locator('.xterm-helper-textarea')).toHaveCount(1);
  await expect(panes(phone).nth(1).locator('.xterm-helper-textarea')).not.toBeFocused();
  await expect(panes(phone).nth(2)).toHaveAttribute('data-focused', 'true');
  await expect(panes(phone).nth(1)).toHaveAttribute('data-focused', 'false');
});

test("the Mac app's menu: nothing behind a dialog, and a key that is text stays text", async ({
  phone,
  daemon,
}) => {
  const m = await mod(phone);
  const tag = Date.now().toString(36);
  const [id] = await chats(phone, daemon, [`Menu chat ${tag}`]);
  await row(phone, id ?? '').click();
  await expect(phone.testId('screen-chat')).toHaveAttribute('data-session-id', id ?? '');

  // A dialog is open: the menu's commands wait (no second sheet, no tile under it).
  await phone.page.keyboard.press(`${m}+Slash`);
  const sheet = phone.testId('shortcuts-sheet');
  await expect(sheet).toBeVisible();
  expect(await phone.page.evaluate(() => window.wandrCommand?.('newChatBeside'))).toBe(true);
  expect(await phone.page.evaluate(() => window.wandrCommand?.('shortcuts'))).toBe(true);
  await expect(panes(phone)).toHaveCount(1);
  await expect(sheet).toHaveCount(1);

  // Dragged with the mouse (to select its text), the dialog stays where it is, open.
  await expect(sheet).toHaveCSS('opacity', '1');
  const before = await sheet.boundingBox();
  const list = await phone.testId('shortcuts-list').boundingBox();
  if (!before || !list) throw new Error('no dialog');
  await phone.page.mouse.move(list.x + 40, list.y + 20);
  await phone.page.mouse.down();
  await phone.page.mouse.move(list.x + 60, list.y + 260, { steps: 8 });
  await phone.page.mouse.up();
  await expect(sheet).toBeVisible();
  expect(await sheet.evaluate((el) => el.style.transform)).toBe('');
  const after = await sheet.boundingBox();
  expect(Math.abs((after?.y ?? 0) - before.y)).toBeLessThan(2);
  expect(Math.abs((after?.x ?? 0) - before.x)).toBeLessThan(2);
  await phone.page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);

  // Typing in the message box: the menu's Delete, run by its key, leaves the text alone;
  // chosen with the mouse it asks.
  await phone.testId('composer-input').fill('a line');
  expect(await phone.page.evaluate(() => window.wandrCommand?.('delete', { key: true }))).toBe(false);
  await expect(phone.testId('delete-dialog')).toHaveCount(0);
  expect(await phone.page.evaluate(() => window.wandrCommand?.('delete', { key: false }))).toBe(true);
  await expect(phone.testId('delete-dialog')).toBeVisible();
  await phone.page.keyboard.press('Escape');
  await expect(phone.testId('delete-dialog')).toHaveCount(0);
});

test("a chat's Changes in a tile beside it; ⌥-click puts a chat in the focused tile", async ({
  phone,
  daemon,
}) => {
  const tag = Date.now().toString(36);
  const [a, b, c] = await chats(phone, daemon, [`Ant ${tag}`, `Bee ${tag}`, `Cat ${tag}`]);
  await row(phone, a ?? '').click();
  await expect(phone.testId('screen-chat')).toHaveAttribute('data-session-id', a ?? '');

  // Right-click on the chat's header: its tile's menu.
  await phone.testId('chat-title').click({ button: 'right' });
  await expect(phone.testId('context-menu')).toBeVisible();
  await phone.testId('menu-changes').click();
  const changes = phone.testId('changes-pane');
  await expect(changes).toBeVisible();
  await expect(changes).toHaveAttribute('data-session-id', a ?? '');
  await expect(panes(phone)).toHaveCount(2);
  // Kept with the tiles: there again after a reload.
  await phone.page.reload();
  await expect(phone.testId('changes-pane')).toBeVisible();

  // ⌥-click: the chat takes the focused tile's place; the Changes tile stays.
  await panes(phone)
    .nth(0)
    .click({ position: { x: 200, y: 300 } });
  await row(phone, b ?? '').click({ modifiers: ['Alt'] });
  await expect(panes(phone)).toHaveCount(2);
  await expect(panes(phone).nth(0).getByTestId('screen-chat')).toHaveAttribute('data-session-id', b ?? '');
  await expect(phone.testId('changes-pane')).toBeVisible();
  // A plain click: the chat alone, the tiles put away.
  await row(phone, c ?? '').click();
  await expect(panes(phone)).toHaveCount(1);
  // Brought back by a chat of theirs: the Changes tile closes with its button.
  await row(phone, b ?? '').click();
  await expect(panes(phone)).toHaveCount(2);
  await phone.testId('changes-close').click();
  await expect(panes(phone)).toHaveCount(1);
});

test('right-click on a code block copies it; the toast shows over its own tile', async ({ phone }) => {
  const m = await mod(phone);
  await phone.page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await newChat(phone, 'claude');
  await send(phone, 'say verbatim:\n```js\nconst answer = 42;\n```');
  await waitTurn(phone, 1);
  // A tile to its right first: the toast belongs over the chat's, on the left.
  await phone.testId('composer-input').focus();
  await phone.page.keyboard.press(`${m}+Backslash`);
  await expect(panes(phone)).toHaveCount(2);
  const code = panes(phone).nth(0).locator('.code-block pre');
  await code.click({ button: 'right' });
  await expect(phone.testId('context-menu')).toBeVisible();
  await phone.testId('menu-copy-code').click();
  await expect(phone.testId('toast')).toBeVisible();
  expect(await phone.page.evaluate(async () => navigator.clipboard.readText())).toContain(
    'const answer = 42;',
  );
  const [toast, tile] = await Promise.all([
    phone.testId('toast').boundingBox(),
    panes(phone).nth(0).boundingBox(),
  ]);
  const mid = (toast?.x ?? 0) + (toast?.width ?? 0) / 2;
  expect(mid).toBeGreaterThan(tile?.x ?? 0);
  expect(mid).toBeLessThan((tile?.x ?? 0) + (tile?.width ?? 0));
});
