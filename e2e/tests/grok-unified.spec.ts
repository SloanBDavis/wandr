/**
 * Unified Grok Build 2.0.x (`grok agent stdio`), played by the ACP fake started that way
 * (e2e/fakes/README.md, "As unified Grok Build"): sub-agents that work in sessions of their own
 * after their turn, its questions and plan approvals, its own permission modes, todos, shells
 * left in the background, turns it starts by itself, its shared host (`--leader`) and side
 * chats it forks itself. Models and levels are in grok.spec.ts.
 */
import { join } from 'node:path';
import type { Locator } from '@playwright/test';
import { Chat, type Item } from '../lib/chat.ts';
import { REPO } from '../lib/daemon.ts';
import { record, str } from '../lib/json.ts';
import { call, list } from '../lib/protocol.ts';
import { DESKTOP, expect, test, type Phone } from '../lib/fixtures.ts';
import { lastText, newChat, send, shot, waitTurn } from '../lib/ui.ts';

const FAKE = join(REPO, 'e2e/fakes/fake-acp.mjs');
// A turn the agent starts by itself ends once it has been quiet this long.
test.use({ daemonOptions: { env: { WANDR_GROK_BIN: FAKE, WANDR_ACP_WAKE_QUIET_MS: '800' } } });

const pendingAsk = (phone: Phone): Locator =>
  phone.page.locator('[data-testid="chat-item-permission"][data-status="pending"]');
const runningRows = (phone: Phone): Locator =>
  phone.page.locator('[data-testid="chat-item-tool"][data-status="running"]');

test('a sub-agent in the background: its card and pill outlive the turn, its steps are inside it, and it ends', async ({
  phone,
}) => {
  await newChat(phone, 'grok');
  await send(phone, 'spawn a subagent');
  await waitTurn(phone, 1);
  // The turn is over, the sub-agent is not: named by its description, at work above the composer.
  const card = phone.testId('transcript').getByTestId('chat-item-task');
  await expect(card).toHaveCount(1);
  await expect(card).toHaveAttribute('data-status', 'running');
  const chip = phone.testId('running-chip');
  await expect(chip).toContainText('Explore the repo');

  // It asks about a command in its own session, then about one under the parent's id.
  await expect(pendingAsk(phone)).toContainText('ls src');
  await shot(phone, 'grok-subagent-asks');
  await pendingAsk(phone).getByTestId('permission-allow').click();
  await expect(pendingAsk(phone)).toContainText('cat README.md');
  await pendingAsk(phone).getByTestId('permission-allow').click();
  await expect(pendingAsk(phone)).toHaveCount(0);

  // Its steps and its words are in its card, none in the main thread.
  await chip.click();
  const sheet = phone.testId('watch-sheet');
  await expect(sheet.locator('h2')).toHaveText('Explore the repo');
  await expect(sheet).toContainText('List the files in src and read the README.');
  await expect(sheet.locator('[data-testid="chat-item-tool"][data-tool="Bash"]')).toHaveCount(2);
  await expect(sheet).toContainText('Found main.js and math.js.');
  await shot(phone, 'grok-subagent-sheet');
  await sheet.getByTestId('watch-close').click();
  await expect(sheet).toBeHidden();

  // It ends when Grok says so; Grok then wakes on the news with a turn of its own.
  await waitTurn(phone, 2);
  await expect(card).toHaveAttribute('data-status', 'done');
  await expect(phone.testId('running-strip')).toHaveCount(0);
  await expect(runningRows(phone)).toHaveCount(0);
  await expect(
    phone.testId('transcript').locator('[data-testid="chat-item-tool"][data-tool="Bash"]'),
  ).toHaveCount(0);
  await expect(lastText(phone)).toContainText('The subagent found main.js and math.js.');
  // The news it woke on is not the user's.
  await expect(phone.testId('chat-item-user')).toHaveText(['spawn a subagent']);
  await shot(phone, 'grok-subagent-done');
});

test("a sub-agent's calls, also one it only asked about, never stay open in the chat", async ({ daemon }) => {
  const chat = await Chat.open(daemon, 'grok');
  await chat.send('spawn a subagent');
  await chat.turns(1);
  const task = await chat.item({ kind: 'tool', name: 'Task' });
  expect(task['status']).toBe('running');
  // Stopping a turn stops its sub-agents too: the app warns first.
  const host = record(chat.ws.frames.find((f) => f.t === 'ready')?.['host']);
  expect(list(host['agentCatalog']).find((a) => a['id'] === 'grok')).toMatchObject({ stopsBackground: true });

  const first = await chat.item({ kind: 'permission', title: 'Run ls src', status: 'pending' });
  // After the turn: the chat needs you again.
  await chat.status('waiting');
  chat.tell('chat.permission', { itemId: first['id'], decision: 'allow' });
  const second = await chat.item({ kind: 'permission', title: 'Run cat README.md', status: 'pending' });
  chat.tell('chat.permission', { itemId: second['id'], decision: 'allow' });
  expect(await chat.turns(2)).toEqual(['completed', 'completed']);
  await chat.settled('idle');

  const inCard = (i: Item): boolean => i['parentId'] === task['id'];
  const tools = chat.of('tool');
  expect(tools.filter(inCard).map((t) => [t['title'], t['status']])).toEqual([
    ['ls src', 'done'],
    ['cat README.md', 'done'],
  ]);
  expect(tools.filter((t) => t['name'] === 'Bash' && !inCard(t))).toEqual([]);
  expect(chat.of('tool').find((t) => t['id'] === task['id'])).toMatchObject({
    status: 'done',
    output: 'src has main.js and math.js.',
  });
  expect(chat.statuses()).toEqual(['idle', 'running', 'idle', 'waiting', 'idle', 'running', 'idle']);
  chat.close();
});

test('a sub-agent whose end says nothing reports its last message, also when the conversation is opened again', async ({
  daemon,
}) => {
  const chat = await Chat.open(daemon, 'grok', undefined, { permissionMode: 'bypassPermissions' });
  await chat.send('spawn a quiet subagent');
  expect(await chat.turns(2)).toEqual(['completed', 'completed']);
  const task = await chat.item({ kind: 'tool', name: 'Task', status: 'done' });
  expect(task['output']).toBe('Found main.js and math.js.');
  const all = list(await call(chat.ws, { t: 'history.list', query: {} }));
  const conversation = str(
    all.find((e) => e['sessionId'] === chat.id),
    'resumeId',
  );
  chat.close();

  // Opened again: its session's updates are replayed in its card, with its report.
  const again = await Chat.open(daemon, 'grok', undefined, {
    resumeId: conversation,
    permissionMode: 'bypassPermissions',
  });
  await expect.poll(() => again.of('turn').length).toBe(2);
  const cards = again.of('tool').filter((t) => t['name'] === 'Task');
  expect(cards).toHaveLength(1);
  const card = record(cards[0]);
  expect(card).toMatchObject({ status: 'done', output: 'Found main.js and math.js.' });
  const inside = again.items().filter((i) => i['parentId'] === card['id']);
  expect(inside.map((i) => [i['kind'], i['kind'] === 'tool' ? i['title'] : i['text']])).toEqual([
    ['tool', 'ls src'],
    ['text', 'Found main.js and math.js.'],
  ]);
  again.close();
});

test('bypass permissions and auto: Grok is told as the session opens, and asks nothing', async ({
  daemon,
}) => {
  const yolo = await Chat.open(daemon, 'grok', undefined, { permissionMode: 'bypassPermissions' });
  expect(await yolo.turn('what is your permission mode')).toBe('completed');
  expect(yolo.lastText()).toContain('Permission mode: **always-approve**; _meta: {"yoloMode":true}');
  expect(yolo.info()['permissionMode']).toBe('bypassPermissions');
  expect(await yolo.turn('run tests')).toBe('completed');
  expect(yolo.of('permission')).toEqual([]);
  expect(yolo.of('tool')).toMatchObject([{ name: 'Bash', status: 'done' }]);
  // Should it ask all the same, wandr allows it: bypass never leaves the user approving steps.
  expect(await yolo.turn('run tests asking anyway')).toBe('completed');
  expect(yolo.of('permission')).toMatchObject([{ status: 'allowed' }]);
  expect(yolo.of('tool')).toMatchObject([
    { name: 'Bash', status: 'done' },
    { name: 'Bash', status: 'done' },
  ]);
  // Its own modes are offered, and switched natively.
  expect(yolo.info()['permissionModes']).toEqual(['default', 'plan', 'auto', 'bypassPermissions']);
  yolo.tell('chat.setMode', { permissionMode: 'default' });
  await expect.poll(() => yolo.info()['permissionMode']).toBe('default');
  expect(await yolo.turn('what is your permission mode')).toBe('completed');
  expect(yolo.lastText()).toContain('Permission mode: **default**');
  yolo.close();

  // Bypass picked in a chat that is open (from plan): Grok will not take its own yolo then,
  // so it leaves plan mode and wandr allows what it asks. The picker shows bypass.
  const later = await Chat.open(daemon, 'grok', undefined, { permissionMode: 'plan' });
  expect(await later.turn('what is your permission mode')).toBe('completed');
  expect(later.lastText()).toContain('Permission mode: **plan**');
  later.tell('chat.setMode', { permissionMode: 'bypassPermissions' });
  await expect.poll(() => later.info()['permissionMode']).toBe('bypassPermissions');
  expect(await later.turn('what is your permission mode')).toBe('completed');
  expect(later.lastText()).toContain('Permission mode: **default**');
  expect(await later.turn('run tests')).toBe('completed');
  expect(later.of('permission')).toMatchObject([{ status: 'allowed' }]);
  expect(later.of('tool')).toMatchObject([{ name: 'Bash', status: 'done' }]);
  expect(later.of('notice')).toEqual([]);
  later.close();

  const auto = await Chat.open(daemon, 'grok', undefined, { permissionMode: 'auto' });
  expect(await auto.turn('what is your permission mode')).toBe('completed');
  expect(auto.lastText()).toContain('Permission mode: **auto**; _meta: {"autoMode":true}');
  expect(auto.info()['permissionMode']).toBe('auto');
  auto.close();
});

test('its questions are question cards, answered in the shape each method asks for', async ({ phone }) => {
  await newChat(phone, 'grok');
  // wandr says it shows questions: x.ai/ask_user_question.
  await send(phone, 'ask me something');
  const card = phone.page.locator('[data-testid="chat-item-question"][data-status="pending"]');
  await expect(card).toContainText('Which color?');
  await expect(card).toContainText('Which platforms?');
  await shot(phone, 'grok-question');
  const option = (label: string): Locator => card.getByTestId('question-option').filter({ hasText: label });
  await option('Red').click();
  await option('iOS').click();
  await option('Web').click();
  await card.getByTestId('question-submit').click();
  await waitTurn(phone, 1);
  await expect(lastText(phone)).toContainText(
    'Received (_x.ai/ask_user_question): {"outcome":"accepted","answers":{"Which color?":"Red","Which platforms?":["iOS","Web"]}}',
  );
  // The call that asked is the card: no row of its own.
  await expect(phone.page.locator('[data-testid="chat-item-tool"]')).toHaveCount(0);

  await send(phone, 'ask the cursor way');
  await expect(card).toContainText('A few questions');
  await option('Blue').click();
  await option('Android').click();
  await card.getByTestId('question-submit').click();
  await waitTurn(phone, 2);
  await expect(lastText(phone)).toContainText('"questionId":"color","selectedOptionIds":["blue"]');
  await expect(lastText(phone)).toContainText('"questionId":"platforms","selectedOptionIds":["android"]');
  await expect(phone.page.locator('[data-testid="chat-item-question"][data-status="answered"]')).toHaveCount(
    2,
  );
});

test('a plan to approve: approved, or sent back with what to change', async ({ phone }) => {
  await newChat(phone, 'grok');
  await send(phone, 'make a plan');
  await expect(pendingAsk(phone)).toContainText('Grok Build has a plan');
  await expect(pendingAsk(phone).getByTestId('permission-allow')).toHaveText(/Approve/);
  await expect(phone.testId('transcript')).toContainText('Return a + b instead of a - b.');
  await shot(phone, 'grok-plan');
  await pendingAsk(phone).getByTestId('permission-allow').click();
  await waitTurn(phone, 1);
  await expect(lastText(phone)).toContainText('Plan approved; starting.');

  await send(phone, 'plan the cursor way');
  await expect(pendingAsk(phone)).toBeVisible();
  await expect(phone.testId('transcript')).toContainText('Fix the subtraction bug in add().');
  await pendingAsk(phone).getByTestId('permission-deny-feedback').click();
  await phone.testId('permission-deny-message').fill('Write a test first');
  await phone.testId('permission-deny-send').click();
  await waitTurn(phone, 2);
  await expect(lastText(phone)).toContainText('Revising the plan: Write a test first.');
});

test('todos, a folder listing and a Grep with a * in it look like the tools they are', async ({ phone }) => {
  await newChat(phone, 'grok');
  await send(phone, 'track todos');
  await waitTurn(phone, 1);
  const todos = phone.testId('chat-item-todo');
  await expect(todos).toHaveCount(3);
  await expect(todos.locator('.todo-progress')).toHaveText(['0 of 3', '1 of 3', '3 of 3']);
  // Updates name only some of the items, by id: the list keeps the rest.
  await expect(todos.nth(1).locator('.todo-text')).toHaveText(['Read the code', 'Fix add', 'Run the tests']);
  await expect(todos.nth(1).locator('li.todo-in_progress .todo-text')).toHaveText('Fix add');
  await shot(phone, 'grok-todos');

  await send(phone, 'look around');
  await waitTurn(phone, 2);
  await expect(phone.page.locator('[data-testid="chat-item-tool"][data-tool="Glob"]')).toContainText('src');
  await expect(phone.page.locator('[data-testid="chat-item-tool"][data-tool="Grep"]')).toContainText(
    'Search: TODO*',
  );
});

test('a shell left in the background: above the composer with its output after the turn, until it ends', async ({
  phone,
}) => {
  await newChat(phone, 'grok');
  await send(phone, 'start the dev server');
  await waitTurn(phone, 1);
  await expect(lastText(phone)).toContainText('Started the dev server in the background.');
  const chip = phone.testId('running-chip');
  await expect(chip).toContainText('npm run dev');
  await chip.click();
  const sheet = phone.testId('watch-sheet');
  await expect(sheet.locator('.tool-output')).toContainText('ready on http://localhost:5173');
  await expect(sheet.locator('.tool-output')).toContainText('compiled in 120ms');
  await shot(phone, 'grok-background-shell');
  await sheet.getByTestId('watch-close').click();
  // Its end wakes Grok, which says so in a turn of its own.
  await waitTurn(phone, 2);
  await expect(phone.testId('running-strip')).toHaveCount(0);
  const tool = phone.page.locator('[data-testid="chat-item-tool"][data-tool="Bash"]').first();
  await expect(tool).toHaveAttribute('data-status', 'done');
  await expect(lastText(phone)).toContainText('The dev server exited.');
  await shot(phone, 'grok-background-shell-done');
});

test('a turn Grok starts by itself opens and closes like any other, and its news stays out of the replay', async ({
  daemon,
}) => {
  const chat = await Chat.open(daemon, 'grok');
  await chat.send('remind me in a moment');
  expect(await chat.turns(2)).toEqual(['completed', 'completed']);
  await chat.settled('idle');
  expect(chat.story()).toEqual(['remind me in a moment', '(completed)', '(completed)']);
  expect(chat.statuses()).toEqual(['idle', 'running', 'idle', 'running', 'idle']);
  expect(chat.lastText()).toBe('Reminder: stretch your legs.');
  expect(chat.of('tool')).toMatchObject([{ name: 'Bash', title: 'date', status: 'done' }]);
  const all = list(await call(chat.ws, { t: 'history.list', query: {} }));
  const conversation = str(
    all.find((e) => e['sessionId'] === chat.id),
    'resumeId',
  );
  chat.close();

  // The same conversation opened again: replayed, without the news it woke on.
  const again = await Chat.open(daemon, 'grok', undefined, { resumeId: conversation });
  await expect.poll(() => again.of('turn').length).toBe(2);
  expect(again.story()).toEqual(['remind me in a moment', '(completed)', '(completed)']);
  expect(again.lastText()).toBe('Reminder: stretch your legs.');
  again.close();
});

test('it joins the shared host with --leader', async ({ daemon }) => {
  const chat = await Chat.open(daemon, 'grok');
  expect(await chat.turn('how were you started')).toBe('completed');
  expect(chat.lastText()).toBe('Started with: agent --leader stdio');
  chat.close();
});

test('when the shared host cannot be joined, it starts on its own, without a word about it', async ({
  daemon,
}) => {
  await daemon.relaunch({ env: { FAKE_ACP_LEADER_FAIL: '1' } }).then((r) => r.ready);
  try {
    const chat = await Chat.open(daemon, 'grok');
    expect(await chat.turn('how were you started')).toBe('completed');
    expect(chat.lastText()).toBe('Started with: agent stdio');
    expect(chat.of('notice')).toEqual([]);
    // Not tried again for the next one.
    const next = await Chat.open(daemon, 'grok');
    expect(await next.turn('how were you started')).toBe('completed');
    expect(next.lastText()).toBe('Started with: agent stdio');
    chat.close();
    next.close();
  } finally {
    await daemon.restart();
  }
});

test.describe('on a computer', () => {
  test.use({ phoneOptions: DESKTOP });

  test('/btw forks the conversation in Grok itself', async ({ phone }) => {
    await newChat(phone, 'grok');
    await send(phone, 'hello there');
    await waitTurn(phone, 1);
    const input = phone.testId('composer-input');
    await input.fill('/btw what came before');
    await phone.testId('composer-send').click();
    const panes = phone.testId('pane');
    await expect(panes).toHaveCount(2);
    const side = panes.nth(1);
    await expect(side.getByTestId('chat-item-text').last()).toContainText(
      'Before this you said: "hello there"',
      {
        timeout: 20_000,
      },
    );
    await expect(side.getByTestId('chat-item-user')).toHaveText(['what came before']);
    await expect(side.getByText('could not copy the conversation')).toHaveCount(0);
    await shot(phone, 'grok-side-chat');
  });
});
