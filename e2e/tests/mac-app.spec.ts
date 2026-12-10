/**
 * The Mac app's window is this web app in a web view (apple/Wandr/Mac/WebShell.swift):
 * a desktop-sized page marked `html.mac-app`, with the pairing handed in by the app.
 * These tests are that page in a browser of the same size.
 */
import { expect, test, type Phone } from '../lib/fixtures.ts';
import { send, shot, waitTurn } from '../lib/ui.ts';

/** The app's boot script, as far as the page's look goes: `html.mac-app`, set before the page's own code runs. */
const MARK_MAC_APP = `(function () {
  var mark = function () { document.documentElement.classList.add('mac-app'); };
  if (document.documentElement) mark();
  else new MutationObserver(function (_, o) {
    if (!document.documentElement) return;
    mark();
    o.disconnect();
  }).observe(document, { childList: true });
})();`;

const near = (a: number | undefined, b: number): boolean => Math.abs((a ?? -99) - b) <= 1;

/**
 * The window's title strip: the app lays a native view over the top 28 points that moves
 * the window and takes every click there. Here it is an element that does the same, so a
 * button of the page that slides under it cannot be clicked in these tests either.
 */
const WINDOW_STRIP = `addEventListener('DOMContentLoaded', function () {
  var strip = document.createElement('div');
  strip.setAttribute('data-testid', 'window-strip');
  strip.style.cssText = 'position:fixed;top:0;left:0;right:0;height:28px;z-index:2147483647';
  document.body.appendChild(strip);
});`;

async function asMacApp(phone: Phone): Promise<void> {
  await phone.page.addInitScript({ content: MARK_MAC_APP });
  await phone.page.addInitScript({ content: WINDOW_STRIP });
  await phone.page.setViewportSize({ width: 1280, height: 820 });
  await phone.page.reload();
  await expect(phone.testId('conn-state')).toHaveAttribute('data-status', 'open');
}

async function bothThemes(phone: Phone, name: string): Promise<void> {
  await phone.page.emulateMedia({ colorScheme: 'light' });
  await shot(phone, `${name}-light`);
  await phone.page.emulateMedia({ colorScheme: 'dark' });
  await shot(phone, `${name}-dark`);
}

test('the window: sidebar and chat side by side, below an empty strip for the window buttons', async ({
  phone,
}) => {
  await asMacApp(phone);
  const app = phone.page.locator('.app');
  const box = await app.boundingBox();
  expect(box?.y).toBe(28);
  expect(box?.width).toBe(1280);
  expect(box?.height).toBe(820 - 28);
  await expect(phone.testId('shell')).toHaveClass(/\bwide\b/);
  await bothThemes(phone, 'mac-new-chat');
  // A pill's text is cut to its line: the line leaves room below the baseline (g, y, p).
  const pill = phone.testId('composer-harness').locator('.chip-text');
  const line = await pill.evaluate((el) => {
    const cs = getComputedStyle(el);
    return Number.parseFloat(cs.lineHeight) / Number.parseFloat(cs.fontSize);
  });
  expect(line).toBeGreaterThanOrEqual(1.3);

  await send(phone, 'please run tests');
  await phone.testId('chat-item-permission').getByTestId('permission-allow').click();
  await waitTurn(phone, 1);
  await send(phone, 'edit file');
  await phone.testId('chat-item-permission').last().getByTestId('permission-allow').click();
  await waitTurn(phone, 2);
  await bothThemes(phone, 'mac-chat');

  // With the pointer over an answer, a button copies it.
  await phone.page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  const answer = phone.testId('chat-item-text').last();
  const copy = answer.getByTestId('msg-copy');
  await phone.page.mouse.move(700, 790);
  await expect(copy).toHaveCSS('opacity', '0');
  await answer.hover();
  await expect(copy).toHaveCSS('opacity', '1');
  await copy.click();
  await expect(phone.testId('toast')).toContainText('Copied');
  const copied = await phone.page.evaluate(async () => navigator.clipboard.readText());
  const firstWord = (await answer.innerText()).trim().split(/\s+/)[0] ?? '';
  expect(firstWord.length).toBeGreaterThan(0);
  expect(copied).toContain(firstWord);

  // Cmd/Ctrl+K from the composer: the palette, its field ready to type; Escape puts it away.
  await phone.testId('composer-input').click();
  await phone.page.keyboard.press('ControlOrMeta+k');
  await expect(phone.testId('command-palette-input')).toBeFocused();
  await phone.page.keyboard.press('Escape');
  await expect(phone.testId('command-palette')).toHaveCount(0);
});

test('the sidebar resizes by its edge, the computer opens as a dialog, the context ring names its tokens', async ({
  phone,
}) => {
  await asMacApp(phone);
  const sidebar = phone.testId('sidebar');
  // A desktop app's column at first (the compact density).
  expect((await sidebar.boundingBox())?.width).toBe(256);
  const edge = phone.testId('sidebar-resizer');
  const at = await edge.boundingBox();
  if (at === null) throw new Error('no resizer');
  await phone.page.mouse.move(at.x + at.width / 2, 400);
  await phone.page.mouse.down();
  await phone.page.mouse.move(300, 400, { steps: 5 });
  await phone.page.mouse.up();
  expect((await sidebar.boundingBox())?.width).toBe(300);
  // Kept for next time, within its limits.
  await phone.page.reload();
  await expect(phone.testId('conn-state')).toHaveAttribute('data-status', 'open');
  expect((await sidebar.boundingBox())?.width).toBe(300);
  expect((await phone.page.locator('.main').boundingBox())?.x).toBe(300);
  // A double-click: the usual width again.
  await edge.dblclick();
  expect((await sidebar.boundingBox())?.width).toBe(256);
  await edge.focus();
  await phone.page.keyboard.press('ArrowLeft');
  expect((await sidebar.boundingBox())?.width).toBe(240);
  await phone.page.reload();
  await expect(phone.testId('conn-state')).toHaveAttribute('data-status', 'open');
  expect((await sidebar.boundingBox())?.width).toBe(240);

  // "This computer" is a dialog in the middle of the window, not a phone's sheet.
  // Clicked at its top edge, right under the window's strip.
  await phone.testId('open-computer').click({ position: { x: 20, y: 2 } });
  const sheet = phone.testId('computer-sheet');
  await expect(sheet).toBeVisible();
  await phone.page.waitForTimeout(400);
  const box = await sheet.boundingBox();
  expect(box?.width).toBe(520);
  expect(Math.round((box?.x ?? 0) + (box?.width ?? 0) / 2)).toBe(640);
  expect(box?.height).toBeLessThanOrEqual(680);
  await bothThemes(phone, 'mac-computer');
  await phone.page.keyboard.press('Escape');
  await expect(sheet).toBeHidden();

  await send(phone, 'hello there');
  await waitTurn(phone, 1);
  const ring = phone.testId('context-ring');
  // Pointing at it shows the tokens where the percentage was.
  await expect(ring).toHaveText('21%', { useInnerText: true });
  await ring.hover();
  await expect(phone.testId('context-tokens')).toBeVisible();
  await expect(ring).toHaveText('42k / 200k', { useInnerText: true });
  await shot(phone, 'mac-context-hover');
  // A click keeps them there with the pointer gone, and another click lets go.
  await ring.click();
  await phone.page.mouse.move(600, 300);
  await expect(ring).toHaveText('42k / 200k', { useInnerText: true });
  await ring.click();
  await phone.page.mouse.move(600, 300);
  await expect(ring).toHaveText('21%', { useInnerText: true });
  await phone
    .testId('composer-file')
    .setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('x') });
  await expect(phone.testId('composer-att')).toHaveCount(1);
  await ring.hover();
  await shot(phone, 'mac-composer-file');
});

/** The app's message handler (WebShell.swift), as far as the page sees it: what the page posts, kept on <html>. */
const SHELL_HANDLER = `window.webkit = { messageHandlers: { wandr: { postMessage: function (m) {
  var el = document.documentElement;
  el.dataset.shellMessages = (el.dataset.shellMessages || '') + JSON.stringify(m) + ';';
} } } };`;

test('pairing a phone: a button in the sidebar and in "This computer" asks the app for the QR code', async ({
  phone,
}) => {
  const posted = () => phone.page.locator('html').getAttribute('data-shell-messages');
  // A browser (or the phone) has no app to ask: no button.
  await expect(phone.testId('sidebar-pair-phone')).toHaveCount(0);
  await phone.page.addInitScript({ content: SHELL_HANDLER });
  await asMacApp(phone);

  const button = phone.testId('sidebar-pair-phone');
  await expect(button).toBeVisible();
  await expect(button).toHaveAttribute('aria-label', 'Pair a phone');
  // Next to New chat, at the top of the sidebar, clear of the window's strip.
  const box = await button.boundingBox();
  expect(box?.y).toBeGreaterThanOrEqual(28);
  await bothThemes(phone, 'mac-pair-button');
  await button.click();
  expect(await posted()).toBe('{"type":"pairPhone"};');

  await phone.testId('open-computer').click();
  const row = phone.testId('settings-pair-phone');
  await expect(row).toContainText('Pair a phone');
  await row.click();
  await expect(phone.testId('computer-sheet')).toBeHidden();
  // (Settings also asks this app for its devices: an app before 0.5.4 does not answer, and none show.)
  expect((await posted())?.match(/"pairPhone"/g)).toHaveLength(2);
  await expect(phone.testId('paired-devices')).toHaveCount(0);
});

/** The app's message handler as 0.5.4 has it: it answers (devices, updates), from a Mac running wandr. */
const SHELL_ANSWERS = `(function () {
  window.__wandrShell = 'mac';
  window.__wandrLocal = true;
  var devices = [
    { id: 'mac', name: 'Wandr on this Mac', lastSeenAt: Date.now(), createdAt: 0, current: true },
    { id: 'ph1', name: 'iPhone 17', lastSeenAt: Date.now() - 3600e3, createdAt: 0, current: false },
  ];
  var update = { current: '0.5.4', selfUpdating: true, state: 'idle' };
  window.webkit = { messageHandlers: { wandr: { postMessage: function (m) {
    var el = document.documentElement;
    el.dataset.shellMessages = (el.dataset.shellMessages || '') + m.type + ';';
    if (m.type === 'devices') return Promise.resolve(devices);
    if (m.type === 'revokeDevice') {
      devices = devices.filter(function (d) { return d.id !== m.id; });
      return Promise.resolve(true);
    }
    if (m.type === 'update') return Promise.resolve(update);
    if (m.type === 'checkForUpdates') {
      update = { current: '0.5.4', selfUpdating: true, state: 'available', version: '0.5.5' };
      return Promise.resolve(update);
    }
    if (m.type === 'installUpdate')
      return Promise.resolve({ current: '0.5.4', selfUpdating: true, state: 'installing', version: '0.5.5' });
    return Promise.resolve(true);
  } } } };
})();`;

test("⌘, opens Settings: this computer first, then the phones paired with this Mac and the app's updates", async ({
  phone,
}) => {
  await phone.page.addInitScript({ content: SHELL_ANSWERS });
  await asMacApp(phone);
  await phone.page.keyboard.press('ControlOrMeta+Comma');
  const sheet = phone.testId('screen-settings');
  await expect(sheet).toBeVisible();
  await expect(sheet.locator('.sheet-head h2')).toHaveText('Settings');
  // This computer comes first.
  await expect(sheet.locator('.host-cell')).toBeVisible();
  // The devices paired with wandr on this Mac; this app's own has no Revoke.
  const rows = phone.testId('device-row');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText('Wandr on this Mac (this app)');
  await expect(rows.nth(0).getByTestId('device-revoke')).toHaveCount(0);
  await expect(rows.nth(1)).toContainText('iPhone 17');
  await expect(rows.nth(1)).toContainText('Last seen 1 hour ago');
  await shot(phone, 'mac-settings');
  await rows.nth(1).getByTestId('device-revoke').click();
  await phone.testId('revoke-dialog').getByRole('button', { name: 'Revoke' }).click();
  await expect(rows).toHaveCount(1);
  // Updates: checked from here, and installed.
  const status = phone.testId('update-status');
  await expect(status).toHaveText('Not checked yet');
  await phone.testId('update-action').click();
  await expect(status).toHaveText('0.5.5 is available');
  await expect(phone.testId('update-action')).toHaveText('Update and restart');
  await phone.testId('update-action').click();
  await expect(status).toHaveText('Downloading 0.5.5…');
  expect(await phone.page.locator('html').getAttribute('data-shell-messages')).toContain(
    'revokeDevice;devices;checkForUpdates;installUpdate;',
  );
  // An app before the beta channel has no Beta versions switch.
  await expect(phone.testId('update-beta')).toHaveCount(0);
});

/** An app that knows update channels: stable at first; beta offers 0.6.0-beta.2. */
const SHELL_CHANNELS = `(function () {
  window.__wandrShell = 'mac';
  window.__wandrLocal = true;
  var update = { current: '0.5.9', selfUpdating: true, state: 'upToDate', channel: 'stable' };
  window.webkit = { messageHandlers: { wandr: { postMessage: function (m) {
    var el = document.documentElement;
    el.dataset.shellMessages = (el.dataset.shellMessages || '') + m.type + (m.channel ? ':' + m.channel : '') + ';';
    if (m.type === 'devices') return Promise.resolve([]);
    if (m.type === 'update') return Promise.resolve(update);
    if (m.type === 'setUpdateChannel') {
      update = m.channel === 'beta'
        ? { current: '0.5.9', selfUpdating: true, state: 'available', version: '0.6.0-beta.2', channel: 'beta' }
        : { current: '0.5.9', selfUpdating: true, state: 'upToDate', channel: 'stable' };
      return Promise.resolve(update);
    }
    return Promise.resolve(true);
  } } } };
})();`;

test('Settings: Beta versions switches the app to betas and offers the newest one, and back', async ({
  phone,
}) => {
  await phone.page.addInitScript({ content: SHELL_CHANNELS });
  await asMacApp(phone);
  await phone.page.keyboard.press('ControlOrMeta+Comma');
  const status = phone.testId('update-status');
  const beta = phone.testId('update-beta');
  await expect(status).toHaveText('Up to date');
  await expect(beta).not.toBeChecked();
  await expect(phone.testId('update-channel-note')).toHaveText(
    'New features early. Betas can have rough edges.',
  );
  await beta.check();
  await expect(status).toHaveText('0.6.0-beta.2 is available');
  await expect(beta).toBeChecked();
  await expect(phone.testId('update-action')).toHaveText('Update and restart');
  await beta.uncheck();
  await expect(status).toHaveText('Up to date');
  await expect(beta).not.toBeChecked();
  expect(await phone.page.locator('html').getAttribute('data-shell-messages')).toContain(
    'setUpdateChannel:beta;setUpdateChannel:stable;',
  );
});

test('tiles: chats side by side, opened from the sidebar, kept for next time, closed one by one', async ({
  phone,
}) => {
  // The sidebar as a user left it, 320 wide: the main area is 960, the sizes below are of that.
  await phone.page.evaluate(() => localStorage.setItem('pc.sidebarWidth', '320'));
  await asMacApp(phone);
  const panes = phone.testId('pane');
  const focusedPane = phone.page.locator('.pane.focused');
  const rows = phone.testId('session-row');

  await send(phone, 'first chat');
  await waitTurn(phone, 1);
  await expect(panes).toHaveCount(1);
  await expect(phone.testId('pane-close')).toHaveCount(0);

  // A new chat beside this one: two tiles, the new one focused, each half of the main area.
  await phone.testId('pane-split').click({ position: { x: 20, y: 2 } });
  await expect(panes).toHaveCount(2);
  await expect(panes.nth(1)).toHaveAttribute('data-focused', 'true');
  for (const i of [0, 1]) {
    const w = (await panes.nth(i).boundingBox())?.width ?? 0;
    expect(Math.abs(w - 480)).toBeLessThanOrEqual(1);
  }
  // Its first message makes it a chat, in the same tile.
  await focusedPane.getByTestId('composer-input').fill('second chat');
  await focusedPane.getByTestId('composer-send').click();
  await expect(panes.nth(1).getByTestId('chat-item-turn')).toHaveCount(1, { timeout: 20_000 });
  await expect(panes.nth(0).getByTestId('chat-item-user')).toContainText('first chat');
  await expect(panes.nth(1).getByTestId('chat-item-user')).toContainText('second chat');

  // A click in a tile focuses it; a chat already in a tile is focused, not opened twice.
  await panes.nth(0).getByTestId('composer-input').click();
  await expect(panes.nth(0)).toHaveAttribute('data-focused', 'true');
  await rows.filter({ hasText: 'second chat' }).click();
  await expect(panes).toHaveCount(2);
  await expect(panes.nth(1)).toHaveAttribute('data-focused', 'true');

  // A third chat: a new chat has the whole area (the tiles are put away). Then the others
  // join it by Cmd-clicks, one goes out of its tile and back in by a drag from the sidebar.
  await phone.testId('sidebar-new-chat').click();
  await expect(panes).toHaveCount(1);
  await focusedPane.getByTestId('composer-input').fill('third chat');
  await focusedPane.getByTestId('composer-send').click();
  await expect(focusedPane.getByTestId('chat-item-turn')).toHaveCount(1, { timeout: 20_000 });
  await rows.filter({ hasText: 'first chat' }).click({ modifiers: ['ControlOrMeta'] });
  await expect(panes).toHaveCount(2);
  // Beside a tile too narrow to halve again: under it.
  await rows.filter({ hasText: 'second chat' }).click({ modifiers: ['ControlOrMeta'] });
  await expect(panes).toHaveCount(3);
  await expect(panes.nth(2).getByTestId('chat-item-user')).toContainText('second chat');
  expect((await panes.nth(2).boundingBox())?.y).toBe(424);
  await shot(phone, 'mac-tiles-3');
  await panes.nth(2).getByTestId('pane-close').click();
  await expect(panes).toHaveCount(2);
  // Dragged over a tile, the highlight is where it will go: near an edge, that half of the
  // tile; in the middle, the whole tile (it would take its place). It lands there.
  const row = await rows.filter({ hasText: 'second chat' }).boundingBox();
  if (row === null) throw new Error('no row');
  const mark = phone.testId('pane-drop');
  const markAt = async (): Promise<number[] | null> => {
    const b = await mark.boundingBox();
    return b && [b.x, b.y, b.width, b.height].map(Math.round);
  };
  await phone.page.mouse.move(row.x + 60, row.y + row.height / 2);
  await phone.page.mouse.down();
  await phone.page.mouse.move(1100, 650, { steps: 8 });
  await expect(mark).toBeVisible();
  await expect.poll(markAt).toEqual([800, 424, 480, 396]);
  await expect(mark).toHaveAttribute('data-zone', 'bottom');
  await phone.page.mouse.move(560, 424, { steps: 8 });
  await expect.poll(markAt).toEqual([320, 28, 480, 792]);
  await expect(mark).toHaveAttribute('data-zone', 'center');
  await phone.page.mouse.move(340, 400, { steps: 8 });
  await expect.poll(markAt).toEqual([320, 28, 240, 792]);
  await expect(mark).toHaveAttribute('data-zone', 'left');
  await shot(phone, 'mac-tiles-drag');
  await phone.page.mouse.up();
  await expect(mark).toHaveCount(0);
  await expect(panes).toHaveCount(3);
  await expect(panes.nth(0).getByTestId('chat-item-user')).toContainText('second chat');
  await expect(panes.nth(0)).toHaveAttribute('data-focused', 'true');

  // A fourth: that is as many as there are. Here under the tile on the right.
  await panes.nth(2).getByTestId('pane-split').click();
  await expect(panes).toHaveCount(4);
  await expect(phone.testId('pane-split')).toHaveCount(0);
  const boxes = await Promise.all([0, 1, 2, 3].map(async (i) => panes.nth(i).boundingBox()));
  // The main area: 960 wide from x 320, 792 tall from y 28.
  const want = [
    [320, 28, 240, 792],
    [560, 28, 240, 792],
    [800, 28, 480, 396],
    [800, 424, 480, 396],
  ];
  for (const [i, b] of boxes.entries()) {
    const [x, y, w, h] = want[i] ?? [];
    expect(near(b?.x, x ?? -1), `tile ${i} x ${b?.x}`).toBe(true);
    expect(near(b?.y, y ?? -1), `tile ${i} y ${b?.y}`).toBe(true);
    expect(near(b?.width, w ?? -1), `tile ${i} width ${b?.width}`).toBe(true);
    expect(near(b?.height, h ?? -1), `tile ${i} height ${b?.height}`).toBe(true);
  }
  await shot(phone, 'mac-tiles-4');
  // A line per split: the one across the right moves the two tiles there.
  await expect(phone.testId('tile-divider')).toHaveCount(3);
  await phone.page.mouse.move(1040, 424);
  await phone.page.mouse.down();
  await phone.page.mouse.move(1040, 524, { steps: 6 });
  await phone.page.mouse.up();
  expect(Math.round((await panes.nth(2).boundingBox())?.height ?? 0)).toBe(496);
  expect(Math.round((await panes.nth(3).boundingBox())?.height ?? 0)).toBe(296);
  expect(Math.round((await panes.nth(0).boundingBox())?.height ?? 0)).toBe(792);
  await phone.page.locator('[data-testid="tile-divider"][data-split="b"]').dblclick();
  expect(Math.round((await panes.nth(2).boundingBox())?.height ?? 0)).toBe(396);
  await panes.nth(3).getByTestId('pane-close').click();
  await panes.nth(0).getByTestId('pane-close').click();
  await expect(panes).toHaveCount(2);
  await bothThemes(phone, 'mac-tiles');

  // The line between two tiles drags: one side gets more room, down to a least width.
  const line = phone.testId('tile-divider');
  await expect(line).toHaveCount(1);
  const widths = async (): Promise<number[]> =>
    Promise.all([0, 1].map(async (i) => Math.round((await panes.nth(i).boundingBox())?.width ?? 0)));
  expect(await widths()).toEqual([480, 480]);
  await phone.page.mouse.move(800, 400);
  await phone.page.mouse.down();
  await phone.page.mouse.move(920, 400, { steps: 6 });
  await phone.page.mouse.up();
  expect(await widths()).toEqual([600, 360]);
  await phone.page.mouse.move(920, 400);
  await phone.page.mouse.down();
  await phone.page.mouse.move(1270, 400, { steps: 6 });
  await phone.page.mouse.up();
  expect(await widths()).toEqual([660, 300]);
  await shot(phone, 'mac-tiles-resized');

  // The tiles, and where the line was left, are there after a reload.
  await phone.page.reload();
  await expect(phone.testId('conn-state')).toHaveAttribute('data-status', 'open');
  await expect(panes).toHaveCount(2);
  await expect(panes.nth(0).getByTestId('chat-item-user')).toContainText('third chat');
  await expect(panes.nth(1).getByTestId('chat-item-user')).toContainText('first chat');
  expect(await widths()).toEqual([660, 300]);
  // A double-click evens them out.
  await line.dblclick();
  expect(await widths()).toEqual([480, 480]);

  // Deleting a chat closes its tile; the last tile has nothing to close.
  await panes.nth(0).getByTestId('chat-title').click();
  await phone.testId('menu-delete').click();
  await phone.testId('delete-dialog').getByRole('button', { name: 'Delete' }).click();
  await expect(panes).toHaveCount(1);
  await expect(phone.testId('pane-close')).toHaveCount(0);
  await expect(panes.nth(0).getByTestId('chat-item-user')).toContainText('first chat');

  // A phone-sized window shows the focused chat alone.
  await phone.testId('pane-split').click();
  await expect(panes).toHaveCount(2);
  await phone.page.setViewportSize({ width: 600, height: 820 });
  await expect(panes).toHaveCount(1);
});
