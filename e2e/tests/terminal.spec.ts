import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DESKTOP, expect, test, type Phone } from '../lib/fixtures.ts';
import { openChat, openSidebar, openTerminal, shot, startNewChat } from '../lib/ui.ts';

/** Visible terminal text (xterm's DOM renderer, which the app uses on iOS). */
function screen(phone: Phone): ReturnType<Phone['page']['locator']> {
  return phone.testId('terminal').locator('.xterm-rows');
}

async function run(phone: Phone, command: string): Promise<void> {
  await phone.page.keyboard.type(command);
  await phone.page.keyboard.press('Enter');
}

/** The terminal's columns, as the shell sees them (its PTY's size), once they satisfy `ok`. */
async function columns(phone: Phone, ok: (cols: number) => void): Promise<number> {
  // The app sends a new size on the next frame, so a command typed in the same
  // instant may still see the old one: ask until the shell reports what is expected.
  let attempt = 0;
  let cols = 0;
  await expect(async () => {
    attempt += 1;
    await run(phone, `clear; echo "cols${attempt}=$(tput cols)"`);
    const re = new RegExp(`cols${attempt}=(\\d+)`);
    await expect(screen(phone)).toContainText(re, { timeout: 2000 });
    cols = Number(re.exec(await screen(phone).innerText())?.[1]);
    ok(cols);
  }).toPass({ timeout: 10_000 });
  return cols;
}

async function term(phone: Phone, folder?: string): Promise<string> {
  const id = await openTerminal(phone, folder === undefined ? {} : { folder });
  await expect(screen(phone)).toContainText('$');
  await phone.testId('terminal').click();
  return id;
}

test('runs a command and shows its output', async ({ phone }) => {
  await term(phone);
  await run(phone, 'echo "answer=$((6*7))"');
  await expect(screen(phone)).toContainText('answer=42');
  await shot(phone, 'terminal');
});

test('key bar: ctrl-C, tab completion, history arrows, ctrl modifier', async ({ phone, daemon }) => {
  const folder = daemon.folder('term-keys');
  writeFileSync(join(daemon.userHome, folder, 'uniquely-named-file.txt'), 'file-body-xyz\n');
  await term(phone, folder);

  // ^C interrupts a long sleep: the next command runs right away.
  await run(phone, 'sleep 60');
  await phone.testId('key-ctrl-c').click();
  await run(phone, 'echo after-$((1+1))');
  await expect(screen(phone)).toContainText('after-2', { timeout: 5000 });

  // ctrl as a modifier + typed key, too.
  await run(phone, 'sleep 60');
  await phone.testId('key-ctrl').click();
  await expect(phone.testId('key-ctrl')).toHaveAttribute('aria-pressed', 'true');
  await phone.page.keyboard.type('c');
  await expect(phone.testId('key-ctrl')).toHaveAttribute('aria-pressed', 'false');
  await run(phone, 'echo again-$((2+1))');
  await expect(screen(phone)).toContainText('again-3', { timeout: 5000 });

  // Tab completes a file name.
  await phone.page.keyboard.type('cat uniquely');
  await phone.testId('key-tab').click();
  await expect(screen(phone)).toContainText('cat uniquely-named-file.txt');
  await phone.page.keyboard.press('Enter');
  await expect(screen(phone)).toContainText('file-body-xyz');

  // Up recalls the previous command.
  await run(phone, 'clear');
  await expect(screen(phone)).not.toContainText('file-body-xyz');
  await phone.testId('key-up').click();
  await phone.testId('key-up').click();
  await expect(screen(phone)).toContainText('cat uniquely-named-file.txt');
  await phone.page.keyboard.press('Enter');
  await expect(screen(phone)).toContainText('file-body-xyz');
});

test('offline, the terminal says so and what is typed is dropped, not run later', async ({ phone }) => {
  await term(phone);
  await run(phone, 'echo before-$((1+1))');
  await expect(screen(phone)).toContainText('before-2');
  const link = phone.testId('term-title').locator('.title-sub');
  await expect(link).toHaveAttribute('data-link', 'open');
  await phone.goOffline();
  await expect(link).toContainText('Offline');
  await shot(phone, 'terminal-offline');
  await run(phone, 'echo typed-while-$((40+2))');
  await phone.testId('key-ctrl-c').click();
  await phone.goOnline();
  await expect(link).toHaveAttribute('data-link', 'open');
  await expect(link).not.toContainText('Offline');
  await run(phone, 'echo after-$((2+1))');
  await expect(screen(phone)).toContainText('after-3');
  await expect(screen(phone)).not.toContainText('typed-while');
});

test('resizes the PTY when the viewport changes', async ({ phone }) => {
  await term(phone);
  await run(phone, 'echo "size=$(tput cols)x$(tput lines)"');
  await expect(screen(phone)).toContainText(/size=\d+x\d+/);
  const portrait = /size=(\d+)x(\d+)/.exec(await screen(phone).innerText());
  // Rotate to landscape. The app sends the new size on the next frame, so a
  // command typed in the same instant may still see the old one: ask until
  // the shell reports the landscape size.
  await phone.page.setViewportSize({ width: 852, height: 393 });
  let attempt = 0;
  await expect(async () => {
    attempt += 1;
    await run(phone, `clear; echo "wide${attempt}=$(tput cols)x$(tput lines)"`);
    await expect(screen(phone)).toContainText(new RegExp(`wide${attempt}=\\d+x\\d+`), { timeout: 2000 });
    const landscape = new RegExp(`wide${attempt}=(\\d+)x(\\d+)`).exec(await screen(phone).innerText());
    expect(Number(landscape?.[1])).toBeGreaterThan(Number(portrait?.[1]));
    expect(Number(landscape?.[2])).toBeLessThan(Number(portrait?.[2]));
  }).toPass({ timeout: 10_000 });
  // The app fills the landscape screen (no desktop-style framed card on a phone).
  expect((await phone.page.locator('.app').boundingBox())?.width).toBe(852);
  await shot(phone, 'terminal-landscape');
});

test('a full-screen app survives leaving and re-entering the screen', async ({ phone, daemon }) => {
  const folder = daemon.folder('term-less');
  writeFileSync(
    join(daemon.userHome, folder, 'long.txt'),
    Array.from({ length: 300 }, (_, i) => `line number ${i + 1}`).join('\n'),
  );
  const id = await term(phone, folder);
  await run(phone, 'less long.txt');
  await expect(screen(phone)).toContainText('line number 1');
  await phone.page.keyboard.press('Space');
  await expect(screen(phone)).not.toContainText(/line number 1(?!\d)/);
  const shown = /line number (\d+)/.exec(await screen(phone).innerText())?.[1] ?? '';
  expect(Number(shown)).toBeGreaterThan(5);
  // Away to a new chat and back through the sidebar.
  await startNewChat(phone);
  await openChat(phone, id);
  await expect(phone.testId('screen-terminal')).toBeVisible();
  // The same page of less is back on screen.
  await expect(screen(phone)).toContainText(`line number ${shown}`);
  await phone.testId('terminal').click();
  await phone.page.keyboard.press('q');
  await run(phone, 'echo quit-ok');
  await expect(screen(phone)).toContainText('quit-ok');
});

test('large output does not freeze the UI', async ({ phone }) => {
  await term(phone);
  await run(phone, 'seq 1 300000; echo seq-finished');
  await expect(screen(phone)).toContainText('seq-finished', { timeout: 20_000 });
  // Still responsive: navigation and input work right after.
  const t0 = Date.now();
  await openSidebar(phone);
  expect(Date.now() - t0).toBeLessThan(5000);
});

test('a new text size refits the terminal to its screen', async ({ phone }) => {
  await term(phone);
  const before = await columns(phone, (n) => expect(n).toBeGreaterThan(0));
  for (let i = 0; i < 4; i++) await phone.testId('term-font-larger').click(); // oxlint-disable-line no-await-in-loop
  await phone.testId('terminal').click();
  // Larger cells in the same screen: fewer columns, and the shell is told.
  await columns(phone, (n) => expect(n).toBeLessThan(before));
});

test('a terminal that ended does not mark the next one shown in its place as ended', async ({ phone }) => {
  const live = await term(phone);
  await term(phone);
  await run(phone, 'exit');
  const sub = phone.testId('term-title').locator('.title-sub');
  await expect(sub).toContainText('Exited');
  // Straight to the live one: the same screen shows it.
  await openChat(phone, live);
  await expect(sub).not.toContainText('Exited');
  await phone.testId('terminal').click();
  await run(phone, 'echo still-$((1+1))');
  await expect(screen(phone)).toContainText('still-2');
});

test('Clear screen is kept: coming back to the terminal does not bring the old lines back', async ({
  phone,
}) => {
  const id = await term(phone);
  await run(phone, 'echo before-$((2+3))');
  await expect(screen(phone)).toContainText('before-5');
  await phone.testId('term-title').click();
  await phone.testId('menu-term-clear').click();
  await expect(screen(phone)).not.toContainText('before-5');
  await phone.testId('terminal').click();
  await run(phone, 'echo after-$((3+4))');
  await expect(screen(phone)).toContainText('after-7');
  // Away and back: the daemon's screen was cleared too, so its snapshot has no old lines.
  await startNewChat(phone);
  await openChat(phone, id);
  await expect(screen(phone)).toContainText('after-7');
  await expect(screen(phone)).not.toContainText('before-5');
});

test.describe('on a computer', () => {
  test.use({ phoneOptions: DESKTOP });

  test('no key bar unless asked for', async ({ phone }) => {
    await term(phone);
    await expect(phone.testId('term-keybar')).toBeHidden();
    const box = await phone.testId('terminal').boundingBox();
    await phone.testId('term-title').click();
    await phone.testId('menu-term-keys').click();
    await expect(phone.testId('term-keybar')).toBeVisible();
    // The terminal makes room for it.
    await expect
      .poll(async () => (await phone.testId('terminal').boundingBox())?.height)
      .toBeLessThan(box?.height ?? 0);
    // Kept as chosen, for the next terminal too.
    await phone.page.reload();
    await expect(phone.testId('term-keybar')).toBeVisible();
    await phone.testId('term-title').click();
    await phone.testId('menu-term-keys').click();
    await expect(phone.testId('term-keybar')).toBeHidden();
  });

  test('beside another pane, the title stays clear of the header buttons', async ({ phone, daemon }) => {
    await term(phone, daemon.folder('a-terminal-in-a-folder-with-a-rather-long-name-for-its-title'));
    const pane = phone.testId('pane').filter({ has: phone.testId('screen-terminal') });
    await pane.getByTestId('pane-split').click();
    await expect(phone.testId('pane')).toHaveCount(2);
    await expect(pane.getByTestId('pane-close')).toBeVisible();
    const title = await pane.getByTestId('term-title').boundingBox();
    const split = await pane.getByTestId('pane-split').boundingBox();
    expect((title?.x ?? 0) + (title?.width ?? 0)).toBeLessThanOrEqual(split?.x ?? 0);
    // Text size is in the title's menu, and refits the terminal too.
    await pane.getByTestId('terminal').click();
    const before = await columns(phone, (n) => expect(n).toBeGreaterThan(0));
    await pane.getByTestId('term-title').click();
    await phone.testId('term-font-larger').click();
    await pane.getByTestId('term-title').click();
    await phone.testId('term-font-larger').click();
    await pane.getByTestId('terminal').click();
    await columns(phone, (n) => expect(n).toBeLessThan(before));
  });
});
