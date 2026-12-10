/**
 * What the steps of a turn show: a command's output read from its end (and followed while
 * it runs), progress lines as a terminal draws them, a sub-agent's own steps as the chat
 * groups them, diffs highlighted (side by side on a wide screen), and find in the chat.
 * The demo's `demo-vite` and `demo-long` chats, and Claude Code's fake (`helpers at work`).
 */
import type { Locator, Page } from '@playwright/test';
import { DESKTOP, expect, test, type Phone } from '../lib/fixtures.ts';
import { newChat, openChat, send, shot, unfold } from '../lib/ui.ts';

const tool = (phone: Phone, title: string): Locator =>
  phone.testId('transcript').getByTestId('chat-item-tool').filter({ hasText: title }).first();

/** The demo's finished Vite migration, every step in view. */
async function viteSteps(phone: Phone): Promise<void> {
  await phone.page.goto('/?demo=1#/s/demo-vite');
  await expect(phone.testId('transcript')).toBeVisible();
  await unfold(phone);
  const folded = phone.testId('transcript').locator('.tool-summary[aria-expanded="false"]');
  for (let n = await folded.count(); n > 0; n = await folded.count()) await folded.first().click();
}

/** Presses ⌘F, or Ctrl+F off a Mac (the app's own find, not the browser's). */
async function find(page: Page): Promise<void> {
  const mac = await page.evaluate(() => /Mac|iPhone|iPad/.test(navigator.platform));
  await page.keyboard.press(mac ? 'Meta+f' : 'Control+f');
}

/** How far a scroller is from its end. */
const fromEnd = (el: Locator): Promise<number> =>
  el.evaluate((e) => e.scrollHeight - e.scrollTop - e.clientHeight);

test('a command’s output is read from its end; a redrawn progress line shows as it ended; no output says so', async ({
  newPhone,
}) => {
  const phone = await newPhone();
  await viteSteps(phone);

  // 32 lines: the last 24 (the summary is there), the 8 before them on request.
  const tests = tool(phone, 'npx vitest run');
  await tests.locator('.tool-head').click();
  const out = tests.locator('.tool-output');
  await expect(out.getByTestId('output-earlier')).toHaveText('Show 8 earlier lines');
  await expect(out).toContainText('26 passed');
  await expect(out).toContainText('keeps the theme on reload');
  await expect(out).not.toContainText('switches the theme');
  // The end in view, inside the output's own scroller.
  await expect.poll(() => fromEnd(out.locator('pre'))).toBeLessThan(8);
  await shot(phone, 'output-tail');
  await out.getByTestId('output-earlier').click();
  await expect(out).toContainText('switches the theme');
  await expect(out.getByTestId('output-earlier')).toHaveCount(0);

  // npm's progress line, redrawn with carriage returns and erased: only what it ended as.
  const install = tool(phone, 'npm install vite@6');
  await install.locator('.tool-head').click();
  await expect(install.locator('.tool-output')).toContainText('added 3 packages');
  await expect(install.locator('.tool-output')).not.toContainText('reify');

  // An agent leaves out the output of a command that printed nothing.
  const quiet = tool(phone, 'rm -rf node_modules/.vite');
  await quiet.locator('.tool-head').click();
  await expect(quiet.locator('.tool-note')).toHaveText('No output');

  // A diff is highlighted as the code it is (a .ts file here).
  const edit = tool(phone, 'vite.config.ts');
  await edit.locator('.tool-head').click();
  await expect(edit.getByTestId('diff-view')).toHaveClass(/\bhl\b/);
  await expect(edit.locator('.d-code .hljs-keyword').first()).toHaveText('import');
});

test('a sub-agent’s view: its thoughts folded, its steps grouped as in the chat, its report once', async ({
  newPhone,
}) => {
  const phone = await newPhone();
  await phone.page.goto('/?demo=1#/s/demo-vite');
  // A sub-agent stays in view, never folded into the turn's work.
  const card = phone.testId('transcript').getByTestId('chat-item-task');
  await expect(card).toBeVisible();
  await expect(card.getByTestId('task-status')).toHaveText('Done · 4 steps');
  await card.getByTestId('task-open').click();
  const sheet = phone.testId('watch-sheet');
  await expect(sheet).toContainText('Check every Vite plugin in package.json for Vite 6 support.');
  const thought = sheet.getByTestId('task-thought');
  await expect(thought).not.toContainText('peer ranges');
  await thought.locator('.thinking-head').click();
  await expect(thought).toContainText('peer ranges');
  // Four steps in a row: one group, its last two in view and the rest behind its summary.
  const group = sheet.getByTestId('tool-group');
  await expect(group).toHaveCount(1);
  await expect(group.locator('.tool-summary')).toContainText('Ran 1 command, read 1 file');
  await expect(group.getByTestId('chat-item-tool')).toHaveCount(2);
  await expect(sheet.locator('.task-result')).toContainText('All four plugins support Vite 6.');
  await shot(phone, 'task-full');
  await sheet.getByTestId('watch-close').click();
});

test('Claude Code: watching a command that runs, the sheet follows its output until the reader scrolls up', async ({
  phone,
}) => {
  // A short window: the output soon runs past the sheet.
  await phone.page.setViewportSize({ width: 390, height: 520 });
  await newChat(phone, 'claude');
  await send(phone, 'helpers at work');
  const chip = phone.testId('running-chip').filter({ hasText: 'npm run watch' });
  await chip.click();
  const sheet = phone.testId('watch-sheet');
  const body = sheet.getByTestId('watch-body');
  const out = sheet.locator('.tool-output');
  // Watching it, copying it is offered on a phone too.
  await expect(out.locator('.out-copy')).toBeVisible();
  await expect(out).toContainText('change 12', { timeout: 20_000 });
  expect(await body.evaluate((e) => e.scrollHeight > e.clientHeight)).toBe(true);
  await expect.poll(() => fromEnd(body)).toBeLessThan(8);
  await shot(phone, 'watch-follow');
  // Scrolled up: it stays where the reader is, as more comes.
  // (The output may run only a little past the sheet yet: the scroll can stop at the top.)
  await body.evaluate((e) => e.scrollBy(0, -120));
  const top = await body.evaluate((e) => e.scrollTop);
  const away = await fromEnd(body);
  expect(away).toBeGreaterThan(8);
  // More output comes after that (lines land every few hundred ms)...
  const height = await body.evaluate((e) => e.scrollHeight);
  await expect.poll(() => body.evaluate((e) => e.scrollHeight), { timeout: 5000 }).toBeGreaterThan(height);
  // ...and the view is not pulled back to the end: where the reader put it, the new lines below.
  expect(await body.evaluate((e) => e.scrollTop)).toBe(top);
  expect(await fromEnd(body)).toBeGreaterThan(away);
  // Back at the end: followed again.
  await body.evaluate((e) => e.scrollTo(0, e.scrollHeight));
  await expect(out).toContainText('change 16', { timeout: 5000 });
  await expect.poll(() => fromEnd(body)).toBeLessThan(8);
  await sheet.getByTestId('watch-stop').click();
  await expect(sheet.getByTestId('watch-stop')).toHaveCount(0);
  await sheet.getByTestId('watch-close').click();
});

test.describe('on a computer', () => {
  test.use({ phoneOptions: DESKTOP });

  test('a diff side by side, kept for the next one; copy on hover', async ({ newPhone }) => {
    const phone = await newPhone();
    await viteSteps(phone);
    const edit = tool(phone, 'vite.config.ts');
    await edit.locator('.tool-head').click();
    const diff = edit.getByTestId('diff-view');
    await expect(diff).toHaveAttribute('data-split', 'false');
    await diff.hover();
    await diff.getByTestId('diff-split').click();
    await expect(diff).toHaveAttribute('data-split', 'true');
    // The removed line beside the one that replaced it.
    const row = diff.locator('tr', { hasText: 'legacy({' });
    await expect(row.locator('td.s-del')).toHaveCount(2);
    await expect(row.locator('td.s-add')).toHaveCount(2);
    await shot(phone, 'diff-split');
    await phone.page.reload();
    await viteSteps(phone);
    await tool(phone, 'vite.config.ts').locator('.tool-head').click();
    await expect(tool(phone, 'vite.config.ts').getByTestId('diff-view')).toHaveAttribute(
      'data-split',
      'true',
    );
    await tool(phone, 'vite.config.ts').getByTestId('diff-split').click();

    // Copy shows over a command and its output while the pointer is on them.
    const build = tool(phone, 'npm run build');
    await build.locator('.tool-head').click();
    const copy = build.locator('.out-copy');
    await expect(copy).toHaveCSS('opacity', '0');
    await build.locator('.tool-output').hover();
    await expect(copy).toHaveCSS('opacity', '1');
  });

  test('find in the chat opens what folds a match away, and goes up and down the matches', async ({
    newPhone,
  }) => {
    const phone = await newPhone();
    await phone.page.goto('/?demo=1#/s/demo-vite');
    await expect(phone.testId('transcript')).toBeVisible();
    await phone.testId('chat-item-text').last().click();
    await find(phone.page);
    const bar = phone.testId('find-bar');
    await expect(phone.testId('find-input')).toBeFocused();
    // In the output of a step in a folded group, in folded work: all of it opens.
    await phone.testId('find-input').fill('builds the sitemap');
    await expect(phone.testId('find-count')).toHaveText('1 of 1');
    const tests = tool(phone, 'npx vitest run');
    await expect(tests.locator('.tool-output')).toBeInViewport();
    await expect(tests.locator('.tool-output')).toContainText('builds the sitemap');
    await shot(phone, 'find');
    // Several matches: the newest first, then up and down (and round).
    await phone.testId('find-input').fill('plugin-legacy');
    await expect(phone.testId('find-count')).toHaveText(/^(\d+) of \1$/);
    const total = Number((await phone.testId('find-count').textContent())?.split(' of ')[1]);
    expect(total).toBeGreaterThan(2);
    await phone.testId('find-prev').click();
    await expect(phone.testId('find-count')).toHaveText(`${total - 1} of ${total}`);
    const input = phone.testId('find-input');
    await input.press('Enter');
    await input.press('Enter');
    await expect(phone.testId('find-count')).toHaveText(`1 of ${total}`);
    await input.press('Shift+Enter');
    await expect(phone.testId('find-count')).toHaveText(`${total} of ${total}`);
    await input.press('Escape');
    await expect(bar).toHaveCount(0);
  });

  test('find in the chat reaches the start of a long transcript, past what is mounted', async ({
    newPhone,
  }) => {
    const phone = await newPhone();
    await phone.page.goto('/?demo=1&demoItems=2000');
    await openChat(phone, 'demo-long');
    await expect(phone.testId('transcript')).toBeVisible();
    // The first message is far above what is mounted.
    await expect(phone.page.locator('[data-item="L0"]')).toHaveCount(0);
    await phone.testId('chat-item-text').last().click();
    await find(phone.page);
    await phone.testId('find-input').fill('Step 1: keep going');
    await expect(phone.testId('find-count')).toHaveText('1 of 1');
    await expect(phone.page.locator('[data-item="L0"]')).toBeInViewport();
  });
});
