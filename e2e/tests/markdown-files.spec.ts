/**
 * Markdown files an agent links to in a chat: read from the chat's folder (`file.read`,
 * with the same limits as the pages it previews) and shown in the app as a document, in
 * a sheet or a tile beside the chat; what it may not read says why. The agent is the
 * scripted Claude fake (`say verbatim:`).
 */
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Chat } from '../lib/chat.ts';
import { DESKTOP, expect, test, type Phone } from '../lib/fixtures.ts';
import { call, callFails } from '../lib/protocol.ts';
import { lastText, newChat, send, waitTurn } from '../lib/ui.ts';

/** Has the fake say `markdown`, word for word, and waits for its turn to end. */
async function say(phone: Phone, markdown: string): Promise<void> {
  await send(phone, `say verbatim:\n${markdown}`);
  await waitTurn(phone, 1, 'completed', { folded: true });
}

test('file.read reads Markdown in the chat’s folder only, as it does pages', async ({ daemon }) => {
  const chat = await Chat.open(daemon, 'claude', daemon.folder('md-read'));
  const dir = join(daemon.userHome, chat.folder);
  writeFileSync(join(dir, 'plan.md'), '# Plan\n');
  writeFileSync(join(dir, 'notes.markdown'), '# Notes\n');
  writeFileSync(join(dir, 'secret.txt'), 'not a document');
  writeFileSync(join(daemon.userHome, 'outside.md'), '# Outside\n');
  // A link inside the folder to a file outside it, and one named .md to a file that is not.
  symlinkSync(join(daemon.userHome, 'outside.md'), join(dir, 'link.md'));
  symlinkSync(join(dir, 'secret.txt'), join(dir, 'alias.md'));
  writeFileSync(join(dir, 'big.md'), 'x'.repeat(2 * 1024 * 1024 + 1));
  mkdirSync(join(dir, 'folder.md'));
  const read = (path: string): Promise<unknown> =>
    call(chat.ws, { t: 'file.read', sessionId: chat.id, path });
  const refused = (path: string): Promise<string> =>
    callFails(chat.ws, { t: 'file.read', sessionId: chat.id, path });

  expect(await read('plan.md')).toEqual({ path: join(realpathSync(dir), 'plan.md'), text: '# Plan\n' });
  expect(await read(join(dir, 'notes.markdown'))).toMatchObject({ text: '# Notes\n' });
  expect(await refused('secret.txt')).toMatch(/Only web pages .* and Markdown/);
  expect(await refused('alias.md')).toMatch(/Only web pages .* and Markdown/);
  expect(await refused('../outside.md')).toMatch(/outside this chat's folder/);
  expect(await refused('~/outside.md')).toMatch(/outside this chat's folder/);
  expect(await refused('link.md')).toMatch(/outside this chat's folder/);
  expect(await refused('big.md')).toMatch(/too large/);
  expect(await refused('folder.md')).toMatch(/Not a file/);
  expect(await refused('missing.md')).toMatch(/No such file/);
  chat.close();
});

test('a link to a Markdown file opens it in the app, as it is on the computer now', async ({
  phone,
  daemon,
}) => {
  const folder = daemon.folder('md-links');
  const dir = join(daemon.userHome, folder);
  mkdirSync(join(dir, 'docs'), { recursive: true });
  const plan = join(dir, 'docs', 'plan.md');
  writeFileSync(plan, '# The plan\n\n1. Read the code\n2. Fix the bug\n');
  writeFileSync(join(daemon.userHome, 'elsewhere.md'), '# Not this chat’s\n');
  await newChat(phone, 'claude', { folder });
  await say(
    phone,
    `See [the plan](docs/plan.md), [the same](file://${plan}#L2), [elsewhere](../elsewhere.md) and [a gone one](gone.md).`,
  );
  const links = lastText(phone).locator('.doc-link');
  await expect(links).toHaveText(['the plan', 'the same', 'elsewhere', 'a gone one']);

  // Relative to the chat's folder: rendered as Markdown, titled with its name.
  const sheet = phone.testId('document-sheet');
  await links.nth(0).click();
  await expect(sheet).toBeVisible();
  await expect(sheet.locator('.sheet-head h2')).toHaveText('plan.md');
  await expect(phone.testId('document-view').locator('h1')).toHaveText('The plan');
  await expect(phone.testId('document-view').locator('ol li')).toHaveText(['Read the code', 'Fix the bug']);
  await phone.testId('document-close').click();
  await expect(sheet).toBeHidden();

  // Changed on the computer: a link reads it again.
  writeFileSync(plan, '# The plan, again\n');
  await links.nth(1).click();
  await expect(phone.testId('document-view').locator('h1')).toHaveText('The plan, again');
  await phone.testId('document-close').click();
  await expect(sheet).toBeHidden();

  // What the computer will not read, or does not have: why, and nothing opens.
  await links.nth(2).click();
  await expect(phone.testId('toast')).toHaveText("That file is outside this chat's folder.");
  await links.nth(3).click();
  await expect(phone.testId('toast')).toContainText('No such file: gone.md');
  await expect(sheet).toHaveCount(0);
});

test.describe('on a computer', () => {
  test.use({ phoneOptions: DESKTOP });

  test('a Markdown file opened from a link goes beside the chat, and is there after a reload', async ({
    phone,
    daemon,
  }) => {
    const folder = daemon.folder('md-tile');
    const dir = join(daemon.userHome, folder);
    writeFileSync(join(dir, 'NOTES.md'), '# Notes\n\nKept beside the chat.\n');
    await newChat(phone, 'claude', { folder });
    await say(phone, 'Wrote [the notes](NOTES.md).');
    await lastText(phone).locator('.doc-link').click();
    await expect(phone.testId('document-view').locator('h1')).toHaveText('Notes');
    await phone.testId('document-to-tile').click();
    const tile = phone.testId('document-pane');
    await expect(tile).toBeVisible();
    await expect(tile.locator('.sheet-head h2')).toHaveText('NOTES.md');
    await expect(tile.locator('h1')).toHaveText('Notes');
    await expect(tile).toContainText('Kept beside the chat.');

    // Restored on launch: read from the computer again.
    writeFileSync(join(dir, 'NOTES.md'), '# Notes\n\nStill beside the chat.\n');
    await phone.page.reload();
    await expect(tile).toContainText('Still beside the chat.');
    await phone.testId('document-pane-close').click();
    await expect(tile).toHaveCount(0);
  });
});
