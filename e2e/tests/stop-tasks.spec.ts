/**
 * Sub-agents and commands left running in the background, and what stops them: a
 * message sent while they run must not, the composer's Stop says so first where the
 * agent can only stop everything, and one of them stops alone where the agent (or
 * wandr, for a terminal it runs) can do that. Agents played by the fakes: Claude Code
 * (`helpers at work`), Antigravity (`helpers and a step`) and a plain ACP agent
 * (`terminal in the background`), see e2e/fakes/README.md.
 */
import { join } from 'node:path';
import type { Locator } from '@playwright/test';
import { REPO } from '../lib/daemon.ts';
import { expect, test, type Phone } from '../lib/fixtures.ts';
import { lastText, newChat, send, shot, waitTurn } from '../lib/ui.ts';

const FAKE = join(REPO, 'e2e/fakes/fake-acp.mjs');
test.use({ daemonOptions: { env: { WANDR_ANTIGRAVITY_BIN: FAKE, WANDR_GEMINI_BIN: FAKE } } });

/** A screenshot in the light and in the dark. */
async function shots(phone: Phone, name: string): Promise<void> {
  await phone.page.emulateMedia({ colorScheme: 'light' });
  await shot(phone, `${name}-light`);
  await phone.page.emulateMedia({ colorScheme: 'dark' });
  await shot(phone, `${name}-dark`);
  await phone.page.emulateMedia({ colorScheme: 'light' });
}

const chips = (phone: Phone): Locator => phone.testId('running-chip');
const card = (phone: Phone): Locator => phone.testId('transcript').getByTestId('chat-item-task');

test('Antigravity: a message sent while a sub-agent and a command run goes out after its steps, and the sub-agent keeps running', async ({
  phone,
}) => {
  await newChat(phone, 'antigravity');
  await send(phone, 'helpers and a step');
  await expect(phone.testId('transcript')).toContainText('Now checking the build myself.');
  await expect(chips(phone)).toHaveCount(2);
  // In the middle of its own step: the message waits for that step, and says so.
  await send(phone, 'are you there');
  await expect(phone.testId('queue-label')).toHaveText('After this step');
  await shots(phone, 'stop-tasks-after-step');
  // The step done, it still waits for the command it left running (agy's step is running
  // until it ends: a prompt then fails the turn), then goes out and is answered. The
  // sub-agent was not touched.
  await expect(lastText(phone)).toContainText('You said: are you there', { timeout: 15_000 });
  await expect(phone.testId('queue')).toHaveCount(0);
  // The command is over by then; the sub-agent still works.
  await expect(chips(phone)).toHaveCount(1);
  // The turn it was in ended for the message (its steps fold away); the sub-agent's did not.
  await waitTurn(phone, 1);
  await expect(card(phone)).toHaveAttribute('data-status', 'running');
  await expect(phone.testId('transcript')).not.toContainText('agent executor error');
  // It ends on its own, done.
  await expect(phone.testId('running-strip')).toHaveCount(0, { timeout: 20_000 });
  await expect(card(phone)).toHaveAttribute('data-status', 'done');
});

test('Antigravity: Stop says it stops the sub-agent and the command too, and Keep running keeps them', async ({
  phone,
}) => {
  await newChat(phone, 'antigravity');
  await send(phone, 'helpers and a step');
  await expect(chips(phone)).toHaveCount(2);
  await phone.testId('composer-stop').click();
  const dialog = phone.testId('stop-all-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('a sub-agent and a command running in the background will stop too');
  await shots(phone, 'stop-tasks-stop-all');
  await dialog.getByRole('button', { name: 'Keep running' }).click();
  await expect(dialog).toBeHidden();
  await expect(chips(phone)).toHaveCount(2);
  await expect(phone.testId('chat-item-turn')).toHaveCount(0);

  // Stopped after all: everything goes, as Antigravity's cancel does.
  await phone.testId('composer-stop').click();
  await phone.testId('stop-all-dialog-confirm').click();
  await waitTurn(phone, 1, 'interrupted');
  await expect(phone.testId('running-strip')).toHaveCount(0);
  await expect(card(phone)).not.toHaveAttribute('data-status', 'running');
});

test("Antigravity's sub-agent has no Stop of its own: its agent offers none", async ({ phone }) => {
  await newChat(phone, 'antigravity');
  await send(phone, 'start a worker in the background');
  await expect(lastText(phone)).toContainText('Started a background worker.');
  await chips(phone).click();
  const sheet = phone.testId('watch-sheet');
  await expect(sheet).toBeVisible();
  await expect(sheet.getByTestId('task-status')).toBeVisible();
  await expect(sheet.getByTestId('watch-stop')).toHaveCount(0);
  await sheet.getByTestId('watch-close').click();
});

test('Claude Code: Stop ends the turn alone, then one sub-agent and one command stop on their own', async ({
  phone,
}) => {
  await newChat(phone, 'claude');
  await send(phone, 'helpers at work');
  await expect(chips(phone)).toHaveCount(2);
  await expect(phone.testId('transcript')).toContainText('Both are running in the background.');
  // Claude Code spares them when the host stops each alone: no warning, the turn alone ends.
  await phone.testId('composer-stop').click();
  await expect(phone.testId('stop-all-dialog')).toHaveCount(0);
  await waitTurn(phone, 1, 'interrupted');
  await expect(chips(phone)).toHaveCount(2);

  // The sub-agent, from its sheet: it stops, the command goes on.
  await chips(phone).filter({ hasText: 'Watch the logs' }).click();
  const sheet = phone.testId('watch-sheet');
  const stop = sheet.getByTestId('watch-stop');
  await expect(stop).toHaveText('Stop');
  await shots(phone, 'stop-tasks-watch-agent');
  await stop.click();
  await expect(stop).toHaveCount(0);
  await expect(sheet.getByTestId('task-status')).toHaveText('Done');
  await sheet.getByTestId('watch-close').click();
  await expect(chips(phone)).toHaveCount(1);
  await expect(card(phone)).toHaveAttribute('data-status', 'done');

  // The command: its output so far, then it stops too.
  await chips(phone).click();
  await expect(sheet.locator('.tool-output')).toContainText('change 1', { timeout: 8000 });
  await shots(phone, 'stop-tasks-watch-command');
  await sheet.getByTestId('watch-stop').click();
  await expect(sheet.getByTestId('watch-stop')).toHaveCount(0);
  await expect(sheet.locator('.tool-output')).toContainText('Stopped');
  await sheet.getByTestId('watch-close').click();
  await expect(phone.testId('running-strip')).toHaveCount(0);
});

test('an ACP agent: a command in a terminal wandr runs stops alone, and the agent hears it ended', async ({
  phone,
}) => {
  await newChat(phone, 'gemini');
  await send(phone, 'start a terminal in the background');
  await expect(lastText(phone)).toContainText('Started the server in a terminal.');
  // The agent marks it as work in the background (wandr's `_meta.wandr.background`).
  await expect(chips(phone)).toHaveCount(1);
  // Gemini CLI says nothing about what its Stop does to such work: no warning.
  await chips(phone).click();
  const sheet = phone.testId('watch-sheet');
  await expect(sheet.locator('.tool-output')).toContainText('serving');
  await sheet.getByTestId('watch-stop').click();
  await sheet.getByTestId('watch-close').click();
  await expect(lastText(phone)).toContainText('The server stopped (SIGTERM).');
  await waitTurn(phone, 1);
  await expect(phone.testId('running-strip')).toHaveCount(0);
});
