/**
 * Antigravity (`agy acp`), played by the scripted ACP fake started as `acp` (see
 * e2e/fakes/README.md): its artifacts as documents, its command reports, its own
 * conversation store in "All chats", and what a new chat offers before any session.
 * The same flows against the real CLI: antigravity-real.spec.ts.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Chat } from '../lib/chat.ts';
import { expect, test } from '../lib/fixtures.ts';
import { REPO } from '../lib/daemon.ts';
import { lastText, newChat, searchAll, send, shot, waitTurn } from '../lib/ui.ts';

const FAKE = join(REPO, 'e2e/fakes/fake-acp.mjs');
test.use({ daemonOptions: { env: { WANDR_ANTIGRAVITY_BIN: FAKE } } });

test('a plan is a document: its card and its link open it, and Proceed answers it', async ({ phone }) => {
  await newChat(phone, 'antigravity');
  await send(phone, 'write a plan to fix add');
  await waitTurn(phone, 1);
  const card = phone.testId('chat-item-document');
  await expect(card).toHaveCount(1);
  await expect(card).toContainText('Fix add in math.js');
  await expect(card).toContainText('Fix the subtraction bug in add() and check the output.');
  await expect(card).toContainText('Waiting for your review');
  await shot(phone, 'agy-plan-card');

  await card.getByTestId('document-open').click();
  const sheet = phone.testId('document-sheet');
  await expect(sheet).toBeVisible();
  await expect(phone.testId('document-view').locator('h2')).toHaveText([
    'Proposed Changes',
    'Verification Plan',
  ]);
  await shot(phone, 'agy-plan-open');
  await phone.testId('document-close').click();
  await expect(sheet).toBeHidden();

  // The answer links to the file on the computer: the link opens the same document.
  const link = lastText(phone).locator('.doc-link');
  await expect(link).toHaveText('implementation_plan.md');
  await link.click();
  await expect(sheet).toHaveCount(1);
  await expect(sheet).toBeVisible();
  await phone.testId('document-close').click();
  await expect(sheet).toBeHidden();

  await card.getByTestId('document-proceed').click();
  await expect(phone.testId('chat-item-user').last()).toHaveText('Proceed');
  await waitTurn(phone, 2);
  await expect(phone.testId('document-proceed')).toHaveCount(0);
});

test('a document edited in place shows its whole text, once', async ({ phone }) => {
  await newChat(phone, 'antigravity');
  await send(phone, 'update the task list');
  await waitTurn(phone, 1);
  // Written, then edited: the latest version is the card in view.
  const card = phone.testId('chat-item-document');
  await expect(card).toHaveCount(1);
  await expect(card).toContainText('Tasks');
  await card.getByTestId('document-open').click();
  const view = phone.testId('document-view');
  await expect(view).toContainText('Fix add');
  await expect(view).toContainText('Run main.js');
  await expect(view.locator('input[type="checkbox"]:checked')).toHaveCount(1);
  await phone.testId('document-close').click();
});

test("a command's output without Antigravity's report header, and its exit code", async ({ phone }) => {
  await newChat(phone, 'antigravity');
  await send(phone, 'list files');
  await waitTurn(phone, 1);
  const tool = phone.page.locator('[data-testid="chat-item-tool"][data-tool="Bash"]');
  await tool.locator('.tool-head').click();
  const out = tool.locator('.tool-output');
  await expect(out).toHaveText(/^README\.md\nsrc\n?$/);
  await expect(tool).not.toContainText('Created At');
  await expect(tool).not.toContainText('Command output');
});

test('a sub-agent: named by its role above the composer and in the chat, its steps inside it', async ({
  phone,
}) => {
  await newChat(phone, 'antigravity');
  await send(phone, 'delegate the file listing');
  // At work: its role names it, with what it runs now.
  const chip = phone.testId('running-chip');
  await expect(chip).toContainText('Source Code Explorer (research)');
  await expect(phone.testId('running-steps')).toHaveText(
    /^Running ls src · 1 step$|^Running head -3 src\/math\.js · 2 steps$/,
  );
  const card = phone.testId('transcript').getByTestId('chat-item-task');
  await expect(card).toHaveAttribute('data-status', 'running');
  await shot(phone, 'agy-subagent-running');
  await chip.click();
  const sheet = phone.testId('watch-sheet');
  await expect(sheet.locator('h2')).toHaveText('Source Code Explorer (research)');
  await expect(sheet).toContainText('List the files in src and say what each does.');
  await expect(sheet.locator('[data-testid="chat-item-tool"][data-tool="Bash"]')).toHaveCount(2, {
    timeout: 10_000,
  });
  await sheet.getByTestId('watch-close').click();
  await expect(sheet).toBeHidden();
  await waitTurn(phone, 1);
  // Done: its two steps are in its card, none in the main thread.
  await expect(card).toHaveAttribute('data-status', 'done');
  await expect(card.getByTestId('task-status')).toHaveText('Done · 2 steps');
  await expect(phone.testId('running-strip')).toHaveCount(0);
  await expect(phone.page.locator('[data-testid="chat-item-tool"][data-tool="Bash"]')).toHaveCount(0);
  await expect(lastText(phone)).toContainText('The subagent found main.js and math.js.');
  await shot(phone, 'agy-subagent-done');
});

test('a sub-agent left working in the background does not hold up the next message', async ({ phone }) => {
  await newChat(phone, 'antigravity');
  await send(phone, 'start a worker in the background');
  await expect(lastText(phone)).toContainText('Started a background worker.');
  // agy keeps that turn open while the worker runs: the next message goes out anyway,
  // which ends it, and is answered while the worker is still at it.
  const chip = phone.testId('running-chip');
  await expect(chip).toHaveText(/Background Worker/);
  await expect(chip).not.toContainText('(self)');
  await send(phone, 'are you there');
  await expect(lastText(phone)).toContainText('You said: are you there', { timeout: 4000 });
  await expect(phone.testId('chat-item-turn')).toHaveCount(1);
  await expect(chip).toBeVisible();
  await shot(phone, 'agy-background-reply');
  // The worker finishes later, on its own, and with it the turn.
  await waitTurn(phone, 2);
  await expect(phone.testId('running-strip')).toHaveCount(0);
  await expect(phone.testId('transcript').getByTestId('chat-item-task')).toHaveAttribute(
    'data-status',
    'done',
  );
  await expect(phone.testId('transcript')).toContainText('The background worker finished.');
});

test('an agent that keeps waking itself still hears a message sent while it works', async ({ phone }) => {
  await newChat(phone, 'antigravity');
  await send(phone, 'keep checking the board');
  // Its turn never ends on its own: it waits, wakes, checks and waits again.
  await expect(phone.testId('transcript')).toContainText('Check 2: all good');
  // How full the context is shows while it works, not only once a turn ends.
  await expect(phone.testId('chat-item-turn')).toHaveCount(0);
  await expect(phone.testId('context-ring')).toContainText(/[2-9]0%/);
  // agy takes a message during a turn, so it does not wait for a turn that never ends: it
  // goes out between two steps (sent in the middle of one, it waits for it: queue.spec.ts).
  await send(phone, 'are you there');
  await expect(lastText(phone)).toContainText('You said: are you there', { timeout: 5000 });
  await waitTurn(phone, 2);
  await expect(phone.testId('transcript')).not.toContainText('Done checking.');
});

test('stopping sub-agents (manage_subagents) is not one, and ends the ones it stops', async ({ phone }) => {
  await newChat(phone, 'antigravity');
  await send(phone, 'start a worker in the background');
  await expect(lastText(phone)).toContainText('Started a background worker.');
  await expect(phone.testId('running-chip')).toHaveCount(1);
  await send(phone, 'stop the workers');
  await expect(lastText(phone)).toContainText('Stopped the worker.');
  // One sub-agent, and it is over: listing and stopping them started none.
  await expect(phone.testId('running-strip')).toHaveCount(0);
  const cards = phone.testId('transcript').getByTestId('chat-item-task');
  await expect(cards).toHaveCount(1);
  await expect(cards).not.toHaveAttribute('data-status', 'running');
  await waitTurn(phone, 2);
  await expect(phone.page.locator('[data-testid="chat-item-tool"][data-tool="Sub-agents"]')).toHaveCount(2);
});

test('a command left running in the background: above the message box with its output, and the next message waits for it', async ({
  phone,
}) => {
  await newChat(phone, 'antigravity');
  await send(phone, 'start a tick loop');
  await expect(lastText(phone)).toContainText('Started the tick loop in the background.');
  // agy sends no output until the command ends: it comes from agy's own log of it.
  const chip = phone.testId('running-chip');
  await expect(chip).toContainText('for i in 1 2 3');
  await chip.click();
  const sheet = phone.testId('watch-sheet');
  await expect(sheet.locator('.tool-output')).toContainText('tick 1');
  await expect(sheet.locator('.tool-output')).toContainText('tick 2', { timeout: 8000 });
  await shot(phone, 'agy-background-command');
  await sheet.getByTestId('watch-close').click();
  // The turn stays open while the command runs. agy's step is still running then: a prompt
  // would fail the turn ("got status CORTEX_STEP_STATUS_RUNNING"), so the message waits.
  await send(phone, 'are you there');
  await expect(phone.testId('queue')).toHaveCount(1);
  await expect(phone.testId('chat-item-turn')).toHaveCount(0);
  // The command ends on its own, with agy's output; then the message goes out.
  await expect(lastText(phone)).toContainText('You said: are you there', { timeout: 10_000 });
  await waitTurn(phone, 2);
  await expect(phone.testId('transcript')).not.toContainText('agent executor error');
  await expect(phone.testId('running-strip')).toHaveCount(0);
  const tool = phone.page.locator('[data-testid="chat-item-tool"][data-tool="Bash"]').first();
  await expect(tool).toHaveAttribute('data-status', 'done');
  await tool.locator('.tool-head').click();
  await expect(tool.locator('.tool-output')).toHaveText(/^tick 1\ntick 2\ntick 3\n?$/);
});

test('"All chats" searches the text of Antigravity\'s own conversations', async ({ phone, daemon }) => {
  // A conversation started at the computer: only Antigravity's own files have it.
  const id = '7f4c2a10-0000-4000-8000-000000000001';
  const logs = join(daemon.userHome, '.gemini/antigravity-cli/brain', id, '.system_generated/logs');
  mkdirSync(logs, { recursive: true });
  const lines = [
    {
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      created_at: '2026-11-27T20:00:00Z',
      content:
        '<USER_REQUEST>\nWhy does the capybara importer drop rows?\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n</ADDITIONAL_METADATA>',
    },
    {
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      created_at: '2026-11-27T20:00:05Z',
      content: 'The importer skips rows whose date has a timezone; the narwhal parser rejects them.',
    },
  ];
  writeFileSync(join(logs, 'transcript.jsonl'), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);

  // Found by a word of the request and by a word of the answer, under its request as title.
  for (const word of ['capybara', 'narwhal']) {
    const rows = await searchAll(phone, word);
    const hit = rows.filter({ hasText: 'Why does the capybara importer drop rows?' });
    await expect(hit).toHaveCount(1);
    await expect(hit).toHaveAttribute('data-agent', 'antigravity');
    await phone.testId('search-cancel').click();
  }
});

test('a new chat offers the commands and models of earlier sessions, even before the first chat here', async ({
  phone,
  daemon,
}) => {
  // After a session: its slash commands are offered before the next chat has one.
  await newChat(phone, 'antigravity');
  await phone.testId('composer-slash').click();
  const palette = phone.testId('slash-palette');
  await expect(palette.getByTestId('slash-item').filter({ hasText: 'review' })).toHaveCount(1);
  await phone.page.keyboard.press('Escape');

  // Nothing remembered (a first run of wandr), but past Antigravity sessions on the
  // computer: one is reopened in the background to learn what a new chat can pick.
  rmSync(join(daemon.home, 'acp-options.json'), { force: true });
  phone.allowConsole(/WebSocket connection to .* failed/);
  await daemon.restart();
  await expect(phone.testId('conn-state')).toHaveAttribute('data-status', 'open', { timeout: 20_000 });
  await expect(async () => {
    await phone.page.reload();
    await newChat(phone, 'antigravity');
    await expect(phone.testId('composer-model')).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 20_000 });
  await phone.testId('composer-model').click();
  await expect(phone.testId('model-menu').getByTestId('model-fake-flash')).toBeVisible();
});

test('after a restart, a sub-agent of an earlier turn that works again leaves no second card', async ({
  daemon,
}) => {
  const chat = await Chat.open(daemon, 'antigravity');
  expect(await chat.turn('delegate the exploration')).toBe('completed');
  const task = (): unknown[] => chat.of('tool').filter((t) => t['name'] === 'Task');
  expect(task()).toHaveLength(1);
  await daemon.restart();
  const again = await chat.reopen(daemon);
  // agy replays the conversation as it opens again; the chat has it already.
  expect(await again.turn('ask the helper again')).toBe('completed');
  expect(again.lastText()).toBe('The helper looked again.');
  expect(again.of('tool').filter((t) => t['name'] === 'Task')).toHaveLength(1);
  expect(again.of('tool').find((t) => t['title'] === 'ls test')).toMatchObject({ status: 'done' });
  again.close();
});
