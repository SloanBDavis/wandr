/**
 * The Mac app's window buttons in the page's top row (packages/web/src/lib/titlebar.ts,
 * apple/Wandr/Mac/BrowserViews.swift `ShellView`): no strip above the page; the page tells
 * the app which parts of the row are empty, and only there does the app's view take the
 * pointer (to move the window). Everything else in the row is the page's.
 */
import { expect, test, type Phone } from '../lib/fixtures.ts';
import { openComputer, send, shot, waitTurn } from '../lib/ui.ts';

/**
 * The app's boot script and message handler as far as the page sees them, and its view over
 * the top of the page: presses where the app's view would take them never reach the page, so
 * a button of the page that it covers cannot be clicked here either. The page's last
 * `titlebar` message is kept on <html>.
 */
const APP = `(function () {
  window.__wandrShell = 'mac';
  window.__wandrLocal = true;
  window.wandrNative = { browser: 1, notifications: 1, titlebar: 1 };
  var mark = function () {
    document.documentElement.classList.add('mac-app');
    document.documentElement.style.setProperty('--mac-lights', '76px');
  };
  if (document.documentElement) mark();
  else new MutationObserver(function (_, o) {
    if (!document.documentElement) return;
    mark();
    o.disconnect();
  }).observe(document, { childList: true });
  // The app's view over the page takes the pointer there: here the page never hears of
  // those presses (counted on <html> as the window's).
  var bar = null;
  var take = function (e) {
    var h = bar && bar.height > 0 ? bar.height : 28;
    var spans = bar && bar.height > 0 ? bar.drag : [[0, innerWidth]];
    if (e.clientY >= h) return;
    for (var i = 0; i < spans.length; i++) {
      if (e.clientX >= spans[i][0] && e.clientX <= spans[i][1]) {
        e.stopImmediatePropagation();
        e.preventDefault();
        if (e.type === 'pointerdown') {
          var el = document.documentElement;
          el.dataset.windowMoves = String(Number(el.dataset.windowMoves || 0) + 1);
        }
        return;
      }
    }
  };
  ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'dblclick', 'contextmenu'].forEach(function (t) {
    addEventListener(t, take, true);
  });
  window.webkit = { messageHandlers: { wandr: { postMessage: function (m) {
    if (m.type === 'titlebar') {
      document.documentElement.dataset.titlebar = JSON.stringify(m);
      bar = m;
    }
    if (m.type === 'devices') return Promise.resolve([]);
    if (m.type === 'notifications') return Promise.resolve({ on: false, denied: false });
    if (m.type === 'openAtLogin') return Promise.resolve(false);
    if (m.type === 'update') return Promise.resolve({ current: '0.7.0', selfUpdating: true, state: 'idle' });
    return Promise.resolve(true);
  } } } };
})();`;

interface Titlebar {
  height: number;
  drag: [number, number][];
}

function parse(raw: string | null): Titlebar | undefined {
  const x: unknown = raw ? JSON.parse(raw) : undefined;
  if (typeof x !== 'object' || x === null || !('height' in x) || !('drag' in x)) return undefined;
  const { height, drag } = x;
  if (typeof height !== 'number' || !Array.isArray(drag)) return undefined;
  return { height, drag: drag.filter((d): d is [number, number] => Array.isArray(d) && d.length === 2) };
}

async function asMacApp(phone: Phone, before?: string): Promise<void> {
  if (before) await phone.page.addInitScript({ content: before });
  await phone.page.addInitScript({ content: APP });
  await phone.page.setViewportSize({ width: 1280, height: 820 });
  await phone.page.reload();
  await expect(phone.testId('conn-state')).toHaveAttribute('data-status', 'open');
}

/** The page's last word to the app about its row, once it has said one with `height`. */
async function titlebar(phone: Phone, height: number): Promise<Titlebar> {
  const html = phone.page.locator('html');
  await expect
    .poll(async () => {
      return parse(await html.getAttribute('data-titlebar'))?.height ?? -1;
    })
    .toBe(height);
  const t = parse(await html.getAttribute('data-titlebar'));
  if (!t) throw new Error('no titlebar message');
  return t;
}

/** Where the page has `testid`'s middle, in CSS px. */
async function middle(phone: Phone, testid: string): Promise<{ x: number; y: number }> {
  const box = await phone.testId(testid).first().boundingBox();
  if (!box) throw new Error(`no ${testid}`);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

const inSpans = (t: Titlebar, x: number): boolean => t.drag.some(([a, b]) => x >= a && x <= b);

test('the window buttons share the top row: no strip above the page, its buttons take clicks, its empty parts move the window', async ({
  phone,
}) => {
  await asMacApp(phone);
  await expect(phone.page.locator('html')).toHaveClass(/\bmac-titlebar\b/);
  const app = await phone.page.locator('.app').boundingBox();
  expect(app?.y).toBe(0);
  expect(app?.height).toBe(820);
  const row = await titlebar(phone, 38);
  await shot(phone, 'mac-titlebar');

  // The sidebar's header leaves the buttons their room, and keeps the computer's name: no
  // pairing button (the app's menu has it), and a connection that is fine is only its dot.
  const computer = await phone.testId('open-computer').boundingBox();
  expect(computer?.x).toBeGreaterThanOrEqual(76);
  await expect(phone.testId('sidebar-pair-phone')).toHaveCount(0);
  await expect(phone.testId('conn-state').locator('.conn-sep')).toBeHidden();

  // The buttons in the row are the page's, the space around them the window's.
  for (const id of ['open-computer', 'sidebar-new-chat', 'pane-split']) {
    const at = await middle(phone, id);
    expect(at.y).toBeLessThan(38);
    expect(inSpans(row, at.x), `${id} is under the part that moves the window`).toBe(false);
  }
  const sidebarRight = (await phone.testId('sidebar').boundingBox())?.width ?? 0;
  expect(inSpans(row, sidebarRight + 40), 'the chat header beside the sidebar does not move the window').toBe(
    true,
  );
  // Each part that moves the window is a header's empty space.
  for (const [a, b] of row.drag) {
    const empty = await phone.page.evaluate(
      ({ x, y }) => {
        const el = document.elementFromPoint(x, y);
        return el !== null && el.closest('button, a[href], input') === null;
      },
      { x: (a + b) / 2, y: 19 },
    );
    expect(empty, `the part ${a}–${b} covers a control`).toBe(true);
  }

  // A press on the empty header is the window's.
  await phone.page.mouse.click(sidebarRight + 40, 19);
  await expect(phone.page.locator('html')).toHaveAttribute('data-window-moves', '1');

  // Clicked where the app's view is over the page: they work. (A chat to split beside: a
  // new chat is not split.)
  await send(phone, 'first chat');
  await waitTurn(phone, 1);
  await phone.testId('pane-split').click();
  await expect(phone.testId('pane')).toHaveCount(2);
  // A new pane: the row's parts follow it.
  await expect.poll(async () => (await titlebar(phone, 38)).drag).not.toEqual(row.drag);
  await phone.testId('pane-close').last().click();
  await expect(phone.testId('pane')).toHaveCount(1);
  await phone.testId('open-computer').click();
  await expect(phone.testId('screen-settings')).toBeVisible();
});

test('the chats put away: the first pane makes room for the window buttons; comfortable density keeps the strip', async ({
  phone,
}) => {
  await asMacApp(phone, `localStorage.setItem('pc.sidebarHidden', 'true');`);
  await titlebar(phone, 38);
  const show = await phone.testId('show-sidebar').boundingBox();
  expect(show?.x).toBeGreaterThanOrEqual(76);
  await phone.testId('show-sidebar').click();
  await expect(phone.testId('sidebar')).toBeVisible();
  // The room moves to the sidebar's header.
  await expect(phone.testId('show-sidebar')).toHaveCount(0);
  expect((await phone.testId('open-computer').boundingBox())?.x).toBeGreaterThanOrEqual(76);

  // The phone's sizes float their headers over the chat: the app keeps a strip of its own,
  // and the page leaves it empty.
  await openComputer(phone);
  await phone.testId('density-comfortable').click();
  await titlebar(phone, 0);
  await expect(phone.page.locator('html')).not.toHaveClass(/\bmac-titlebar\b/);
  expect((await phone.page.locator('.app').boundingBox())?.y).toBe(28);
  await phone.testId('density-compact').click();
  await titlebar(phone, 38);
  expect((await phone.page.locator('.app').boundingBox())?.y).toBe(0);
});
