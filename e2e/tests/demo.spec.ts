import { expect, test } from '../lib/fixtures.ts';
import {
  closeComputer,
  closeSidebar,
  openChat,
  openComputer,
  openSidebar,
  row,
  searchAll,
  send,
  shot,
  startNewChat,
  unfold,
} from '../lib/ui.ts';

test('demo mode: the main flows render without errors', async ({ newPhone }) => {
  const phone = await newPhone();
  await phone.page.goto('/?demo=1');
  // Opens into a ready new chat.
  await expect(phone.testId('screen-chat')).toHaveAttribute('data-draft', 'true');
  await expect(phone.testId('quick-pick')).not.toHaveCount(0);
  await shot(phone, 'demo-new-chat');
  await openSidebar(phone);
  await expect(phone.testId('demo-banner')).toBeVisible();
  await expect(phone.testId('section-waiting')).toBeVisible();
  await expect(phone.testId('section-chats')).toBeVisible();
  // Archived chats are not in the sidebar.
  await expect(row(phone, 'demo-ci')).toHaveCount(0);
  await shot(phone, 'demo-sidebar');

  // A chat waiting for approval.
  await openChat(phone, 'demo-auth');
  await expect(phone.testId('chat-item-permission').last()).toHaveAttribute('data-status', 'pending');
  await shot(phone, 'demo-auth');

  // A finished turn with a sub-agent, todos, a table and code.
  await openChat(phone, 'demo-vite');
  // The finished turn's steps are behind its folded line.
  await expect(phone.testId('work-toggle').first()).toBeVisible();
  await unfold(phone);
  await expect(phone.testId('chat-item-task').first()).toBeVisible();
  await expect(phone.testId('chat-item-todo').first()).toBeVisible();
  await expect(phone.testId('transcript').locator('table').first()).toBeVisible();
  await shot(phone, 'demo-vite');

  // Images in a bubble, a tool card and a message; the viewer.
  await openChat(phone, 'demo-design');
  await expect(phone.testId('chat-image')).toHaveCount(4);
  await phone.testId('chat-image').first().click();
  await expect(phone.testId('image-viewer')).toBeVisible();
  await expect(phone.testId('viewer-count')).toHaveText('1 of 2');
  await shot(phone, 'demo-viewer');
  await phone.testId('viewer-close').click();
  await expect(phone.testId('image-viewer')).toBeHidden();

  // A question.
  await openChat(phone, 'demo-chart');
  await expect(phone.testId('chat-item-question').last()).toHaveAttribute('data-status', 'pending');

  // The simulated terminal.
  await openChat(phone, 'demo-shell');
  await expect(phone.testId('terminal').locator('.xterm-rows')).not.toHaveText('');
  await shot(phone, 'demo-shell');

  // All chats: results from several harnesses, an archived one comes back.
  const rows = await searchAll(phone, 'the');
  await expect(rows.first()).toBeVisible();
  const agents = new Set(await rows.evaluateAll((els) => els.map((e) => e.getAttribute('data-agent'))));
  expect(agents.size).toBeGreaterThan(2);
  const archived = (await searchAll(phone, 'cache')).filter({ hasText: 'CI cache' });
  await expect(archived).toHaveAttribute('data-archived', 'true');
  await shot(phone, 'demo-search');
  await archived.click();
  await expect(phone.testId('screen-chat')).toHaveAttribute('data-session-id', 'demo-ci');
  await openSidebar(phone);
  await expect(row(phone, 'demo-ci')).toBeVisible();

  // Slash commands from the session.
  await openChat(phone, 'demo-vite');
  await phone.testId('composer-input').fill('/');
  await expect(phone.testId('slash-group')).not.toHaveCount(1);
  await shot(phone, 'demo-slash');
  await phone.testId('composer-input').fill('');

  // This computer, in the demo.
  await openComputer(phone);
  await expect(phone.testId('settings-exit-demo')).toBeVisible();
  await shot(phone, 'demo-settings');
  await phone.testId('settings-exit-demo').click();
  await expect(phone.testId('screen-pair')).toBeVisible();
});

test('demo mode: archive, undo and a first message', async ({ newPhone }, testInfo) => {
  const phone = await newPhone();
  // TEMPORARY: a trace when it fails, for a failure seen in CI only.
  const tracing = phone.page.context().tracing;
  await tracing.start({ screenshots: true, snapshots: true });
  try {
    await phone.page.goto('/?demo=1');
    await openSidebar(phone);
    await row(phone, 'demo-notes').click({ button: 'right' });
    await phone.testId('row-menu').getByTestId('menu-archive').click();
    await expect(row(phone, 'demo-notes')).toHaveCount(0);
    await phone.testId('toast-undo').click();
    await expect(row(phone, 'demo-notes')).toBeVisible();
    const focus = await phone.page.evaluate(() => document.activeElement?.outerHTML.slice(0, 200));
    await phone.page.keyboard.press('Escape');
    // The drawer closes, and the message box behind it takes the text.
    await expect(phone.testId('shell'), `Escape left the chats open (focus: ${focus})`).toHaveAttribute(
      'data-drawer',
      'closed',
    );
    await phone.testId('composer-input').fill('Add a dark mode toggle');
    await phone.testId('composer-send').click();
    await expect(phone.testId('screen-chat')).toHaveAttribute('data-session-id', /.+/);
    await expect(phone.testId('chat-item-turn')).toHaveCount(1, { timeout: 20_000 });
    await tracing.stop();
  } catch (err) {
    await tracing.stop({ path: testInfo.outputPath('trace.zip') });
    throw err;
  }
});

test('demo mode: a very long transcript stays usable', async ({ newPhone }) => {
  const phone = await newPhone();
  await phone.page.goto('/?demo=1&demoItems=2000');
  await openChat(phone, 'demo-long');
  await expect(phone.testId('transcript')).toBeVisible();
  // Interactive right away: the composer takes input.
  await phone.testId('composer-input').fill('still responsive');
  await expect(phone.testId('composer-send')).toBeEnabled();
});

test('dark theme renders the main screens', async ({ newPhone }) => {
  const phone = await newPhone();
  await phone.page.emulateMedia({ colorScheme: 'dark' });
  await phone.page.goto('/?demo=1');
  await openSidebar(phone);
  await expect(phone.testId('section-chats')).toBeVisible();
  await shot(phone, 'dark-sidebar');
  await openChat(phone, 'demo-vite');
  // The finished turn's steps are behind its folded line.
  await expect(phone.testId('work-toggle').first()).toBeVisible();
  await unfold(phone);
  await expect(phone.testId('chat-item-task').first()).toBeVisible();
  await shot(phone, 'dark-chat');
  await openChat(phone, 'demo-auth');
  await expect(phone.testId('chat-item-permission').last()).toBeVisible();
  await shot(phone, 'dark-perm');
});

test('the caret and selected text take the app’s own colors, light and dark', async ({ newPhone }) => {
  const phone = await newPhone();
  await phone.page.goto('/?demo=1#/s/demo-vite');
  for (const [scheme, ink, tint] of [
    ['light', 'rgb(24, 24, 27)', 'rgba(24, 24, 27, 0.2)'],
    ['dark', 'rgb(244, 244, 245)', 'rgba(244, 244, 245, 0.26)'],
  ] as const) {
    await phone.page.emulateMedia({ colorScheme: scheme });
    await expect(phone.page.locator('html')).toHaveAttribute('data-theme', scheme);
    for (const el of [phone.testId('composer-input'), phone.testId('chat-item-text').first()]) {
      await expect(el).toBeVisible();
      expect(await el.evaluate((e) => getComputedStyle(e).caretColor)).toBe(ink);
      expect(await el.evaluate((e) => getComputedStyle(e, '::selection').backgroundColor)).toBe(tint);
    }
  }
});

test('demo mode: a linked computer, chosen with the folder; unlinked, its chats go and new chats start here', async ({
  newPhone,
}) => {
  const phone = await newPhone();
  await phone.page.goto('/?demo=1');
  await expect(phone.testId('screen-chat')).toHaveAttribute('data-draft', 'true');
  const folder = phone.testId('composer-folder');
  await expect(folder).toHaveAttribute('data-machine', '');

  // The computer is chosen in the folder sheet, with the folder: its own folders, from its own home.
  await folder.click();
  const picker = phone.testId('folder-picker');
  const box = picker.locator('[data-testid="folder-machine"][data-machine="bx1"]');
  await box.click();
  await expect(box).toHaveAttribute('aria-pressed', 'true');
  await expect(picker.locator('.crumb')).toHaveText('~');
  await expect(picker.getByTestId('folder-entry').filter({ hasText: /^builds$/ })).toBeVisible();
  await picker
    .getByTestId('folder-entry')
    .filter({ hasText: /^code$/ })
    .click();
  await picker.getByTestId('folder-entry').filter({ hasText: /^app$/ }).click();
  await expect(picker.locator('.crumb')).toHaveText('~/code/app');
  await picker.getByTestId('folder-choose').click();
  await expect(folder).toHaveAttribute('data-machine', 'bx1');
  // The laptop icon and the folder: the empty state names the computer.
  await expect(folder).toHaveText('app');
  await expect(phone.testId('new-chat-empty')).toContainText('on build-box');
  // The whole bar fits a phone: the folder chip is not pushed out of sight.
  const width = phone.page.viewportSize()?.width ?? 0;
  expect((await folder.boundingBox())?.x ?? width).toBeLessThan(width - 40);
  // Not a repository there: no worktree.
  await expect(phone.testId('composer-pickers')).toHaveAttribute('data-repo', 'no');

  // A chat there says so.
  await send(phone, 'Is the build green?');
  await expect(phone.testId('chat-machine')).toHaveText('build-box');

  // Unlinked: its chats leave the list, and new chats start on this computer again.
  await startNewChat(phone);
  await expect(folder).toHaveAttribute('data-machine', 'bx1');
  await openSidebar(phone);
  await expect(row(phone, 'demo-gemini')).toHaveCount(1);
  await openComputer(phone);
  await phone.testId('machine-unlink').click();
  await phone.testId('unlink-dialog-confirm').click();
  await expect(phone.testId('machine-row')).toHaveCount(0);
  await closeComputer(phone);
  await expect(row(phone, 'demo-gemini')).toHaveCount(0);
  await expect(phone.page.getByTestId('session-machine')).toHaveCount(0);
  await closeSidebar(phone);
  await expect(folder).toHaveAttribute('data-machine', '');
});

test('the new chat bar and the folder sheet with a linked computer, light and dark', async ({ newPhone }) => {
  for (const scheme of ['light', 'dark'] as const) {
    const phone = await newPhone();
    await phone.page.emulateMedia({ colorScheme: scheme });
    await phone.page.goto('/?demo=1');
    const folder = phone.testId('composer-folder');
    await folder.click();
    const picker = phone.testId('folder-picker');
    await picker.locator('[data-testid="folder-machine"][data-machine="bx1"]').click();
    await expect(picker.getByTestId('folder-entry').first()).toBeVisible();
    await shot(phone, `linked-folder-sheet-${scheme}`);
    await picker.getByTestId('folder-choose').click();
    // The chip shows the laptop and the folder; the empty state names the computer.
    await expect(folder).toHaveAttribute('data-machine', 'bx1');
    await expect(phone.testId('new-chat-empty')).toContainText('on build-box');
    await shot(phone, `linked-new-chat-${scheme}`);
  }
});
