/**
 * The Mac app's browser views (apple/Wandr/Mac/BrowserViews.swift): inside the app a
 * browser panel is a placeholder the app lays a real web view over. Here the app is a
 * stand-in for its message handler that keeps what the page asks it, and the tests
 * play the view's side through `window.wandrBrowserEvent`.
 */
import { createServer } from 'node:http';
import { DESKTOP, expect, test, type Phone } from '../lib/fixtures.ts';
import { record, str } from '../lib/json.ts';
import { call } from '../lib/protocol.ts';
import { row } from '../lib/ui.ts';
import { WsClient } from '../lib/ws.ts';

test.use({ phoneOptions: { ...DESKTOP, deviceScaleFactor: 1 } });

interface Sent {
  type: string;
  id: string | null;
  url?: string;
  rect?: { x: number; y: number; width: number; height: number };
  visible?: boolean;
}

declare global {
  interface Window {
    nativeSent: Sent[];
    wandrBrowserEvent?: (event: unknown) => void;
    // The Mac app's menu (shortcuts.tsx); `key`: run for its key equivalent (desktop.spec.ts).
    wandrCommand?: (name: string, how?: { key?: boolean }) => boolean;
  }
}

/** A 1x1 picture, as the app's snapshot answers. */
const PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

/** The app's boot script and message handler: `views` when it has browser views. */
const shell = (views: boolean): string => `(function () {
  window.__wandrShell = 'mac';
  window.__wandrLocal = true;
  ${views ? 'window.wandrNative = { browser: 1 };' : ''}
  window.nativeSent = [];
  window.webkit = { messageHandlers: { wandr: { postMessage: function (m) {
    if (m && typeof m.type === 'string' && m.type.indexOf('browser.') === 0)
      window.nativeSent.push(JSON.parse(JSON.stringify(m)));
    return Promise.resolve(m && m.type === 'browser.snapshot' ? ${JSON.stringify(PNG)} : true);
  } } } };
  var mark = function () { document.documentElement.classList.add('mac-app'); };
  if (document.documentElement) mark();
  else new MutationObserver(function (_, o) {
    if (!document.documentElement) return;
    mark();
    o.disconnect();
  }).observe(document, { childList: true });
})();`;

async function asMacApp(phone: Phone, views = true): Promise<void> {
  await phone.page.addInitScript({ content: shell(views) });
  await phone.page.setViewportSize({ width: 1280, height: 820 });
  await phone.page.reload();
  await expect(phone.testId('conn-state')).toHaveAttribute('data-status', 'open');
}

const sent = async (phone: Phone): Promise<Sent[]> => phone.page.evaluate(() => window.nativeSent);
const clear = async (phone: Phone): Promise<void> => {
  await phone.page.evaluate(() => {
    window.nativeSent = [];
  });
};
const types = async (phone: Phone): Promise<string[]> => (await sent(phone)).map((m) => m.type);
const last = async (phone: Phone, type: string): Promise<Sent | undefined> =>
  (await sent(phone)).findLast((m) => m.type === type);

/** The placeholder's place, as the page tells the app (CSS px, 2 decimals). */
const placeholder = async (phone: Phone): Promise<Sent['rect']> =>
  phone.testId('browser-native').evaluate((el) => {
    const r = el.getBoundingClientRect();
    const [x, y, width, height] = [r.left, r.top, r.width, r.height].map((v) => Math.round(v * 100) / 100);
    return { x: x ?? 0, y: y ?? 0, width: width ?? 0, height: height ?? 0 };
  });

/** The view's side: an event about view `id`. */
async function event(phone: Phone, e: Record<string, unknown>): Promise<void> {
  await phone.page.evaluate((x) => window.wandrBrowserEvent?.(x), e);
}

const state = (id: string, s: Record<string, unknown>): Record<string, unknown> => ({
  id,
  kind: 'state',
  url: 'https://example.com/',
  title: '',
  loading: false,
  progress: 1,
  canGoBack: false,
  canGoForward: false,
  ...s,
});

/** A browser panel from the new chat's pick, at `address`: the id of its view. */
async function openAt(phone: Phone, address: string): Promise<string> {
  await phone.page.locator('[data-testid="quick-pick"][data-pick="browser"]').click();
  await expect(phone.testId('screen-browser')).toHaveAttribute('data-state', 'blank');
  await expect(phone.testId('screen-browser')).toHaveAttribute('data-native', 'true');
  // Nothing over a blank panel.
  expect(await sent(phone)).toEqual([]);
  await phone.testId('browser-address').fill(address);
  await phone.testId('browser-address').press('Enter');
  await expect.poll(async () => types(phone)).toContain('browser.attach');
  return (await last(phone, 'browser.attach'))?.id ?? '';
}

test('a browser panel is a native view laid over its placeholder, and its bar follows the view', async ({
  phone,
}) => {
  await asMacApp(phone);
  const id = await openAt(phone, 'example.com');
  expect(id).not.toBe('');
  await expect(phone.testId('browser-native')).toHaveAttribute('data-visible', 'true');

  // Made where its placeholder is, then given the keyboard.
  const attach = await last(phone, 'browser.attach');
  expect(attach).toEqual({
    type: 'browser.attach',
    id,
    url: 'https://example.com/',
    rect: await placeholder(phone),
    visible: true,
  });
  const order = await types(phone);
  expect(order.indexOf('browser.focus')).toBeGreaterThan(order.indexOf('browser.attach'));
  expect(await last(phone, 'browser.focus')).toEqual({ type: 'browser.focus', id });
  // The placeholder is the whole panel under the bar.
  const bar = await phone.page.locator('.browser-bar').boundingBox();
  const rect = attach?.rect;
  expect(Math.abs((rect?.y ?? 0) - ((bar?.y ?? 0) + (bar?.height ?? 0)))).toBeLessThanOrEqual(1);

  // Loading: Stop in place of Reload, and the line along the bar.
  await event(phone, state(id, { loading: true, progress: 0.3 }));
  await expect(phone.testId('browser-stop')).toBeVisible();
  await expect(phone.testId('browser-progress')).toHaveAttribute('data-loading', 'true');
  await clear(phone);
  await phone.testId('browser-stop').click();
  expect(await sent(phone)).toEqual([{ type: 'browser.stop', id }]);

  // Loaded: the site in the bar, the title kept by the daemon (the sidebar's name for it).
  await event(phone, state(id, { title: 'Example Domain' }));
  await expect(phone.testId('browser-reload')).toBeVisible();
  await expect(phone.testId('browser-progress')).toHaveAttribute('data-loading', 'false');
  await expect(phone.testId('browser-site')).toHaveText('example.com');
  await expect(row(phone, id)).toContainText('Example Domain');

  // A link followed in the view: the bar follows, Back is there.
  await event(phone, state(id, { url: 'https://example.com/more', title: 'More', canGoBack: true }));
  await expect(phone.testId('browser-address')).toHaveValue('https://example.com/more');
  await expect(phone.testId('browser-back')).toBeEnabled();
  await expect(phone.testId('browser-forward')).toBeDisabled();
  await expect(row(phone, id)).toContainText('More');

  // The bar's buttons ask the view.
  await clear(phone);
  await phone.testId('browser-back').click();
  await phone.testId('browser-reload').click();
  expect(await sent(phone)).toEqual([
    { type: 'browser.back', id },
    { type: 'browser.reload', id },
  ]);

  // Another address: the same view goes there and takes the keyboard.
  await clear(phone);
  await phone.testId('browser-address').fill('example.org/x');
  await phone.testId('browser-address').press('Enter');
  await expect
    .poll(async () => sent(phone))
    .toEqual([
      { type: 'browser.navigate', id, url: 'https://example.org/x' },
      { type: 'browser.focus', id },
    ]);
  await event(phone, state(id, { url: 'https://example.org/x', title: 'Org' }));

  // The keyboard: the address (the keyboard back to the page), back, forward, reload.
  await clear(phone);
  await phone.page.keyboard.press('ControlOrMeta+l');
  await expect(phone.testId('browser-address')).toBeFocused();
  await phone.page.keyboard.press('Escape');
  await phone.page.keyboard.press('ControlOrMeta+BracketLeft');
  await phone.page.keyboard.press('ControlOrMeta+BracketRight');
  await phone.page.keyboard.press('ControlOrMeta+r');
  expect(await sent(phone)).toEqual([
    { type: 'browser.focus', id: null },
    { type: 'browser.back', id },
    { type: 'browser.forward', id },
    { type: 'browser.reload', id },
  ]);
  // The app's menu (Reload, Back, Forward) asks the page first: it is the browser's.
  await clear(phone);
  expect(await phone.page.evaluate(() => window.wandrCommand?.('browserReload'))).toBe(true);
  expect(await phone.page.evaluate(() => window.wandrCommand?.('browserBack'))).toBe(true);
  expect(await sent(phone)).toEqual([
    { type: 'browser.reload', id },
    { type: 'browser.back', id },
  ]);

  // The ⋯ menu over it: a picture of the page takes its place, then the view hides; back after.
  await clear(phone);
  await phone.testId('browser-more').click();
  await expect(phone.testId('menu-rename')).toBeVisible();
  await expect.poll(async () => last(phone, 'browser.frame')).toMatchObject({ id, visible: false });
  expect((await types(phone))[0]).toBe('browser.snapshot');
  await expect(phone.testId('browser-snap')).toBeVisible();
  await expect(phone.testId('browser-native')).toHaveAttribute('data-visible', 'false');
  await phone.page.keyboard.press('Escape');
  await expect(phone.testId('menu-rename')).toHaveCount(0);
  await expect
    .poll(async () => last(phone, 'browser.frame'))
    .toEqual({ type: 'browser.frame', id, rect: await placeholder(phone), visible: true });
  await expect(phone.testId('browser-snap')).toHaveCount(0);

  // A dialog over it (Rename): hidden while it is open, so the dialog can be reached.
  await clear(phone);
  await phone.testId('browser-more').click();
  await phone.testId('menu-rename').click();
  await expect(phone.page.getByText('Rename chat')).toBeVisible();
  await expect(phone.testId('browser-native')).toHaveAttribute('data-visible', 'false');
  await expect.poll(async () => last(phone, 'browser.frame')).toMatchObject({ visible: false });
  await phone.page.keyboard.press('Escape');
  await expect(phone.testId('browser-native')).toHaveAttribute('data-visible', 'true');
  await expect.poll(async () => last(phone, 'browser.frame')).toMatchObject({ visible: true });

  // A chat beside it: the view moves with its tile.
  await clear(phone);
  await phone.testId('pane-split').click();
  const panes = phone.testId('pane');
  await expect(panes).toHaveCount(2);
  await expect.poll(async () => (await last(phone, 'browser.frame'))?.rect).toEqual(await placeholder(phone));
  const narrow = (await placeholder(phone))?.width ?? 0;
  expect(narrow).toBeLessThan(attach?.rect?.width ?? 0);
  expect(await types(phone)).not.toContain('browser.detach');
  expect(await types(phone)).not.toContain('browser.attach');

  // The line between the tiles dragged: followed as it moves, and where it ends.
  await clear(phone);
  const line = await phone.testId('tile-divider').boundingBox();
  if (line === null) throw new Error('no divider');
  await phone.page.mouse.move(line.x + line.width / 2, 400);
  await phone.page.mouse.down();
  await phone.page.mouse.move(line.x + line.width / 2 + 160, 400, { steps: 8 });
  await phone.page.mouse.up();
  await expect.poll(async () => (await last(phone, 'browser.frame'))?.rect).toEqual(await placeholder(phone));
  expect((await placeholder(phone))?.width ?? 0).toBeGreaterThan(narrow + 100);
  const frames = (await sent(phone)).filter((m) => m.type === 'browser.frame');
  expect(frames.length).toBeGreaterThan(1);
  expect(frames.every((m) => m.id === id && m.visible === true)).toBe(true);

  // The other tile focused; the view clicked: its tile is focused again.
  await panes.nth(1).getByTestId('composer-input').click();
  await expect(panes.nth(0)).toHaveAttribute('data-focused', 'false');
  await event(phone, { id, kind: 'focus' });
  await expect(panes.nth(0)).toHaveAttribute('data-focused', 'true');

  // A page that could not be loaded: a note in its place, the view hidden.
  await clear(phone);
  await event(phone, { id, kind: 'failed', url: 'https://example.org/x', message: 'No server there.' });
  await expect(phone.testId('browser-failed')).toContainText('No server there.');
  await expect.poll(async () => last(phone, 'browser.frame')).toMatchObject({ id, visible: false });
  expect(await types(phone)).not.toContain('browser.snapshot');
  // Tried again: shown again once it loads.
  await phone.testId('browser-retry').click();
  await expect(phone.testId('browser-failed')).toHaveCount(0);
  expect(await last(phone, 'browser.reload')).toEqual({ type: 'browser.reload', id });
  await expect.poll(async () => last(phone, 'browser.frame')).toMatchObject({ id, visible: true });

  // Its tile closed: the view is destroyed.
  await clear(phone);
  await panes.nth(0).getByTestId('pane-close').click();
  await expect(panes).toHaveCount(1);
  await expect.poll(async () => sent(phone)).toEqual([{ type: 'browser.detach', id }]);
});

test('a chat dropped under the view: it moves with its tile, and with the line between them', async ({
  phone,
  daemon,
}) => {
  const ws = await WsClient.connect(daemon, await daemon.pairToken());
  const chat = str(
    record(
      await call(ws, {
        t: 'session.create',
        params: { kind: 'agent', agent: 'claude', cwd: daemon.project, title: 'Under the page' },
      }),
    ),
    'id',
  );
  await asMacApp(phone);
  const id = await openAt(phone, 'example.com');
  const tall = (await placeholder(phone))?.height ?? 0;

  // Dragged from the sidebar to the lower part of the browser's tile, and dropped: stacked.
  await clear(phone);
  const from = await row(phone, chat).boundingBox();
  const tile = await phone.testId('pane').boundingBox();
  if (from === null || tile === null) throw new Error('no row or tile');
  await phone.page.mouse.move(from.x + 60, from.y + from.height / 2);
  await phone.page.mouse.down();
  await phone.page.mouse.move(tile.x + tile.width / 2, tile.y + tile.height * 0.92, { steps: 10 });
  await expect(phone.testId('pane-drop')).toHaveAttribute('data-zone', 'bottom');
  await expect(phone.testId('browser-native')).toHaveAttribute('data-visible', 'false');
  await phone.page.mouse.up();
  await expect(phone.testId('pane')).toHaveCount(2);
  await expect(phone.testId('browser-native')).toHaveAttribute('data-visible', 'true');
  await expect.poll(async () => (await last(phone, 'browser.frame'))?.rect).toEqual(await placeholder(phone));
  expect((await placeholder(phone))?.height ?? 0).toBeLessThan(tall * 0.6);
  expect(await last(phone, 'browser.frame')).toMatchObject({ id, visible: true });
  expect(await types(phone)).not.toContain('browser.detach');

  // The line across, dragged down: the view grows with its tile.
  await clear(phone);
  const line = await phone.testId('tile-divider').boundingBox();
  if (line === null) throw new Error('no divider');
  const short = (await placeholder(phone))?.height ?? 0;
  await phone.page.mouse.move(tile.x + tile.width / 2, line.y + line.height / 2);
  await phone.page.mouse.down();
  await phone.page.mouse.move(tile.x + tile.width / 2, line.y + line.height / 2 + 120, { steps: 8 });
  await phone.page.mouse.up();
  await expect.poll(async () => (await last(phone, 'browser.frame'))?.rect).toEqual(await placeholder(phone));
  expect((await placeholder(phone))?.height ?? 0).toBeGreaterThan(short + 100);
});

test('another chat opened: the view goes, and comes back where it was', async ({ phone, daemon }) => {
  const ws = await WsClient.connect(daemon, await daemon.pairToken());
  const other = str(
    record(await call(ws, { t: 'session.create', params: { kind: 'browser', title: 'Other' } })),
    'id',
  );
  await asMacApp(phone);
  const id = await openAt(phone, 'example.com/start');
  await event(phone, state(id, { url: 'https://example.com/start', title: 'Start' }));
  await expect(row(phone, id)).toContainText('Start');

  // The sidebar's drag over it (a row dragged to make a tile): hidden while it lasts.
  await clear(phone);
  await row(phone, other).dispatchEvent('dragstart');
  await expect(phone.testId('browser-native')).toHaveAttribute('data-visible', 'false');
  await row(phone, other).dispatchEvent('dragend');
  await expect(phone.testId('browser-native')).toHaveAttribute('data-visible', 'true');

  // Another chat: the view is destroyed; nothing for a blank panel.
  await clear(phone);
  await row(phone, other).click();
  await expect(
    phone.page.locator(`[data-testid="screen-browser"][data-session-id="${other}"]`),
  ).toBeVisible();
  await expect(phone.testId('screen-browser')).toHaveAttribute('data-state', 'blank');
  await expect.poll(async () => sent(phone)).toEqual([{ type: 'browser.detach', id }]);

  // Back: a view again, at the page it was at.
  await clear(phone);
  await row(phone, id).click();
  await expect.poll(async () => types(phone)).toContain('browser.attach');
  expect(await last(phone, 'browser.attach')).toMatchObject({
    id,
    url: 'https://example.com/start',
    visible: true,
  });
  // Opened from the sidebar, it does not take the keyboard from it.
  expect(await types(phone)).not.toContain('browser.focus');
  ws.close();
});

test('an app without browser views keeps frames', async ({ phone }) => {
  const server = createServer((_, res) => {
    res
      .writeHead(200, { 'content-type': 'text/html' })
      .end('<!doctype html><title>Here</title><h1 id="title">Local page</h1>');
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const a = server.address();
  const port = typeof a === 'object' && a !== null ? a.port : 0;
  try {
    await asMacApp(phone, false);
    await phone.page.locator('[data-testid="quick-pick"][data-pick="browser"]').click();
    await expect(phone.testId('screen-browser')).toHaveAttribute('data-native', 'false');
    await phone.testId('browser-address').fill(String(port));
    await phone.testId('browser-address').press('Enter');
    await expect(phone.page.frameLocator('[data-testid="browser-frame"]').locator('#title')).toHaveText(
      'Local page',
    );
    expect(await sent(phone)).toEqual([]);
  } finally {
    server.close();
  }
});
