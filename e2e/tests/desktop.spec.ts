/**
 * The app on a computer (a browser with a mouse, or the Mac app): a desktop app's compact
 * sizes by default, its sidebar rows' actions under the pointer instead of a swipe, two
 * columns from a half-screen window, and the phone's sizes a setting away. A phone keeps
 * its own whatever the width.
 */
import { DESKTOP, expect, test, type Phone } from '../lib/fixtures.ts';
import { currentId, newChat, openComputer, row, send, shot, waitTurn } from '../lib/ui.ts';

const classes = async (phone: Phone): Promise<string> =>
  (await phone.page.locator('html').getAttribute('class')) ?? '';

const height = async (phone: Phone, selector: string): Promise<number> =>
  Math.round((await phone.page.locator(selector).first().boundingBox())?.height ?? 0);

async function chat(phone: Phone, text: string): Promise<string> {
  await newChat(phone, 'claude');
  await send(phone, text);
  await waitTurn(phone, 1);
  return currentId(phone);
}

test.describe('with a mouse', () => {
  test.use({ phoneOptions: { ...DESKTOP, deviceScaleFactor: 1 } });

  test('compact sizes: a narrow sidebar, a flat docked header, small controls', async ({ phone }) => {
    expect(await classes(phone)).toMatch(/\bdesktop\b/);
    expect(await classes(phone)).toMatch(/\bcompact\b/);
    expect(await classes(phone)).toMatch(/\blayout-wide\b/);
    await chat(phone, 'hello there');
    expect((await phone.testId('sidebar').boundingBox())?.width).toBe(256);
    expect(await height(phone, '.chat-screen .topbar')).toBe(38);
    // The header is docked: the chat scrolls under it, not behind it.
    const head = await phone.page.locator('.chat-screen .topbar').boundingBox();
    const scroller = await phone.page.locator('.chat-scroll').boundingBox();
    expect(scroller?.y).toBe((head?.y ?? 0) + (head?.height ?? 0));
    await expect(phone.page.locator('.edge-fade').first()).toBeHidden();
    expect(await height(phone, '[data-testid="composer-send"]')).toBe(26);
    expect(await height(phone, '[data-testid="session-row"]')).toBeLessThanOrEqual(40);
    // Plain transitions, with no overshoot.
    const spring = await phone.page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue('--spring-bouncy'),
    );
    expect(spring).toContain('cubic-bezier');
    await shot(phone, 'desktop-compact');
  });

  test("a row's actions are under the pointer, and a mouse drag is not a swipe", async ({ phone }) => {
    const first = await chat(phone, 'first chat');
    const second = await chat(phone, 'second chat');
    const firstRow = row(phone, first);
    const actions = phone.page.locator('.swipe', { has: firstRow }).getByTestId('session-actions');
    await expect(actions).toBeHidden();
    await firstRow.hover();
    await expect(actions).toBeVisible();
    await shot(phone, 'desktop-row-hover');

    // A drag sideways with the mouse leaves the row where it is.
    const box = await firstRow.boundingBox();
    if (box === null) throw new Error('no row');
    const content = phone.page.locator('.swipe', { has: firstRow }).locator('.swipe-content');
    await phone.page.mouse.move(box.x + box.width - 30, box.y + box.height / 2);
    await phone.page.mouse.down();
    await phone.page.mouse.move(box.x + 20, box.y + box.height / 2, { steps: 8 });
    expect(await content.evaluate((el) => (el instanceof HTMLElement ? el.style.transform : 'x'))).toBe('');
    await phone.page.mouse.up();

    // Open beside: a tile of its own, next to the open chat.
    await firstRow.hover();
    await actions.getByTestId('session-open-beside').click();
    await expect(phone.testId('pane')).toHaveCount(2);
    // Open already: nothing to open beside.
    await firstRow.hover();
    await expect(actions.getByTestId('session-open-beside')).toHaveCount(0);

    // The menu, as a right click opens it.
    await actions.getByTestId('session-more').click();
    await expect(phone.testId('row-menu')).toBeVisible();
    await expect(phone.testId('menu-rename')).toBeVisible();
    await phone.page.keyboard.press('Escape');
    await expect(phone.testId('row-menu')).toBeHidden();

    // Archive, with its Undo.
    await row(phone, second).hover();
    await phone.page
      .locator('.swipe', { has: row(phone, second) })
      .getByTestId('session-hover-archive')
      .click();
    await expect(row(phone, second)).toHaveCount(0);
    await phone.testId('toast-undo').click();
    await expect(row(phone, second)).toHaveCount(1);
  });

  test('Density: comfortable is the phone-sized look, kept on this device', async ({ phone }) => {
    await openComputer(phone);
    await expect(phone.testId('density-compact')).toHaveAttribute('aria-pressed', 'true');
    await phone.testId('density-comfortable').click();
    expect(await classes(phone)).not.toMatch(/\bcompact\b/);
    expect(await classes(phone)).toMatch(/\bdesktop\b/);
    await phone.testId('computer-close').click();
    expect((await phone.testId('sidebar').boundingBox())?.width).toBe(320);
    expect(await height(phone, '.chat-screen .topbar')).toBe(44);
    await phone.page.reload();
    await expect(phone.testId('conn-state')).toHaveAttribute('data-status', 'open');
    expect(await classes(phone)).not.toMatch(/\bcompact\b/);
    await openComputer(phone);
    await expect(phone.testId('density-comfortable')).toHaveAttribute('aria-pressed', 'true');
    await phone.testId('density-compact').click();
    expect(await classes(phone)).toMatch(/\bcompact\b/);
    await phone.testId('computer-close').click();
    expect((await phone.testId('sidebar').boundingBox())?.width).toBe(256);
  });

  test('two columns down to a half-screen window, then the drawer and its button', async ({ phone }) => {
    await phone.page.setViewportSize({ width: 760, height: 800 });
    await expect(phone.testId('shell')).toHaveClass(/\bwide\b/);
    // The whole window, not a phone-sized card in the middle of it.
    expect((await phone.page.locator('.app').boundingBox())?.width).toBe(760);
    await phone.page.setViewportSize({ width: 600, height: 800 });
    await expect(phone.testId('shell')).toHaveClass(/\bnarrow\b/);
    await phone.testId('open-sidebar').click();
    await expect(phone.testId('shell')).toHaveAttribute('data-drawer', 'open');
  });

  test('Changes, documents and what runs open wide, as much of the window as reads well', async ({
    phone,
  }) => {
    await phone.page.goto('/?demo=1#/s/demo-auth');
    await phone.testId('chat-title').click();
    await phone.testId('menu-changes').click();
    const sheet = phone.testId('changes-sheet');
    await expect(sheet).toBeVisible();
    await phone.page.waitForTimeout(300);
    expect((await sheet.boundingBox())?.width).toBe(960);
    await shot(phone, 'desktop-changes');
  });
});

test('a phone keeps its own sizes, even as wide as a desktop window', async ({ phone }) => {
  expect(await classes(phone)).not.toMatch(/\b(desktop|compact)\b/);
  await phone.page.setViewportSize({ width: 852, height: 393 });
  await expect(phone.testId('shell')).toHaveClass(/\bnarrow\b/);
  await phone.page.setViewportSize({ width: 1180, height: 820 });
  await expect(phone.testId('shell')).toHaveClass(/\bwide\b/);
  expect((await phone.testId('sidebar').boundingBox())?.width).toBe(320);
  await expect(phone.testId('session-actions')).toHaveCount(0);
});

/** The Mac app's mark, set before the page's own code runs (as WebShell.swift does). */
const MARK_MAC_APP = `(function () {
  var mark = function () { document.documentElement.classList.add('mac-app'); };
  if (document.documentElement) mark();
  else new MutationObserver(function (_, o) {
    if (!document.documentElement) return;
    mark();
    o.disconnect();
  }).observe(document, { childList: true });
})();`;

test("the Mac app: compact with a touch-less window, and a narrow window's strip is the chat's colour", async ({
  phone,
}) => {
  await phone.page.addInitScript({ content: MARK_MAC_APP });
  await phone.page.setViewportSize({ width: 1280, height: 820 });
  await phone.page.reload();
  await expect(phone.testId('conn-state')).toHaveAttribute('data-status', 'open');
  expect(await classes(phone)).toMatch(/\bcompact\b/);
  const stripVar = (): Promise<string> =>
    phone.page.evaluate(() => document.documentElement.style.getPropertyValue('--sb-w'));
  expect(await stripVar()).toBe('256px');
  await phone.page.setViewportSize({ width: 600, height: 820 });
  await expect(phone.testId('shell')).toHaveClass(/\bnarrow\b/);
  // No column under the window's strip: all of it the chat's colour, not a gray band.
  expect(await stripVar()).toBe('0px');
  const colours = await phone.page.evaluate(() => {
    const chatBg = getComputedStyle(document.querySelector('.chat-screen') ?? document.body).backgroundColor;
    return { chatBg, body: getComputedStyle(document.body).backgroundImage };
  });
  expect(colours.body).toContain(`${colours.chatBg} 0px`);
});
