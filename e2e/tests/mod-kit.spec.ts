/**
 * The harness kit's API 1.2 (docs/mods.md, "Agents with code"): what a mod's own
 * agent can show and do like the agents built in (calls closed with their turn,
 * long output cut at its middle, sub-agents, rich details, messages taken in the
 * middle of a turn, settings, what a turn used, processes, history and side
 * chats), and what web code sees of it (e2e/mods/inspector). With
 * e2e/mods/kit-echo, over the protocol and on a phone.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Chat, type Item } from '../lib/chat.ts';
import { REPO, type Daemon } from '../lib/daemon.ts';
import { expect, test } from '../lib/fixtures.ts';
import { call, list } from '../lib/protocol.ts';
import { newChat, send, waitTurn } from '../lib/ui.ts';

const MODS = join(REPO, 'e2e/mods');

/** `wandr mod add <example> --yes`, once per daemon. */
async function install(daemon: Daemon, ...names: string[]): Promise<void> {
  for (const name of names) {
    if (existsSync(join(daemon.home, 'mods', name))) continue;
    const r = await daemon.cli('mod', 'add', join(MODS, name), '--yes');
    expect(r.code, r.out).toBe(0);
  }
}

const tool = (chat: Chat, name: string): Item => {
  const found = chat.of('tool').findLast((t) => t['name'] === name);
  expect(found, `a ${name} call`).toBeDefined();
  return found ?? {};
};

/** The ports `preview.list` offers for the chat. */
async function previews(chat: Chat): Promise<unknown[]> {
  return list(await call(chat.ws, { t: 'preview.list', sessionId: chat.id })).map((s) => s['port']);
}

test('calls a stopped turn left open are closed, also when the harness does not return', async ({
  daemon,
}) => {
  await install(daemon, 'kit-echo');
  const chat = await Chat.open(daemon, 'kit');

  // The harness returns once stopped, without finishing its call: the kit closes it.
  await chat.send('hang please');
  const hang = await chat.item({ kind: 'tool', title: 'sleep 600', status: 'running' });
  chat.tell('chat.interrupt');
  expect(await chat.turns(1)).toEqual(['interrupted']);
  expect(chat.items().find((i) => i['id'] === hang['id'])).toMatchObject({
    status: 'error',
    output: 'zzz\n',
  });
  await chat.settled('idle');

  // One that does not even return: its turn ends a moment later anyway, its call with it.
  await chat.send('stubborn please');
  const stubborn = await chat.item({ kind: 'tool', title: 'sleep 900', status: 'running' });
  chat.tell('chat.interrupt');
  expect(await chat.turns(2)).toEqual(['interrupted', 'interrupted']);
  expect(chat.items().find((i) => i['id'] === stubborn['id'])).toMatchObject({
    status: 'error',
    output: 'Stopped',
  });
  await chat.settled('idle');
  // And the chat goes on.
  await chat.turn('hello again');
  expect(chat.lastText()).toBe('You said: hello again');
});

test('long output keeps its end; tool calls carry rich details; sub-agents hold their own steps', async ({
  daemon,
}) => {
  await install(daemon, 'kit-echo');
  const chat = await Chat.open(daemon, 'kit');

  await chat.turn('big output please');
  const log = tool(chat, 'Bash');
  expect(log['outputTruncated']).toBe(true);
  expect(String(log['output'])).toMatch(/^x+\n… \[\d+ characters omitted\] …\nx*\nERROR at the very end$/);
  expect(String(log['output']).length).toBeLessThan(30_000);
  expect(log).toMatchObject({
    status: 'error',
    title: 'cat build.log',
    detail: { type: 'command', command: 'cat build.log', exitCode: 1 },
  });

  await chat.turn('rich please');
  expect(tool(chat, 'Edit')).toMatchObject({
    title: 'src/app.ts',
    status: 'done',
    detail: { type: 'diff', path: 'src/app.ts', added: 2, removed: 1 },
  });
  expect(String(Object(tool(chat, 'Edit')['detail'])['patch'])).toContain('+three\n+four\n');
  expect(tool(chat, 'Todo')['detail']).toEqual({
    type: 'todos',
    todos: [
      { text: 'Read the code', status: 'completed' },
      { text: 'Write the fix', status: 'in_progress' },
    ],
  });
  expect(tool(chat, 'Document')).toMatchObject({
    title: 'Release plan',
    detail: { type: 'document', title: 'Release plan', text: '# Release plan\n\nShip it.' },
  });
  expect(chat.of('tool').find((t) => t['title'] === 'npm test')).toMatchObject({
    status: 'error',
    detail: { exitCode: 1 },
  });
  expect(list(tool(chat, 'Screenshot')['images'])).toHaveLength(1);

  await chat.turn('subagent please');
  const task = tool(chat, 'Task');
  expect(task).toMatchObject({
    title: 'Look around',
    status: 'done',
    output: 'src has index.ts.',
    input: { prompt: 'List the files in src' },
  });
  const steps = chat.items().filter((i) => i['parentId'] === task['id']);
  expect(steps.map((i) => i['kind'])).toEqual(['thinking', 'tool', 'text']);
  expect(steps[1]).toMatchObject({
    name: 'Bash',
    status: 'done',
    detail: { command: 'ls src', exitCode: 0 },
  });
  expect(steps[2]).toMatchObject({ text: 'src has index.ts.', streaming: false });
  // The agent's own answer is the chat's, not the sub-agent's.
  expect(chat.of('text').at(-1)).toMatchObject({ text: 'The agent looked around.' });
  expect(chat.of('text').at(-1)?.['parentId']).toBeUndefined();
  await chat.settled('idle');
});

test('a message sent in the middle of a turn is taken in at once (steer)', async ({ daemon }) => {
  await install(daemon, 'kit-echo');
  const chat = await Chat.open(daemon, 'kit');
  await chat.send('wait for more');
  await chat.status('running');
  await chat.send('carry on');
  expect(await chat.turns(2)).toEqual(['completed', 'completed']);
  expect(chat.story()).toEqual(['wait for more', 'carry on', '(completed)', '(completed)']);
  expect(chat.lastText()).toMatch(/You also said: carry on$/);
  await chat.settled('idle');
});

test('modes, thinking levels, what the harness reports and what a turn used', async ({ daemon }) => {
  await install(daemon, 'kit-echo');
  const chat = await Chat.open(daemon, 'kit');
  await chat.turn('mode?');
  expect(chat.lastText()).toBe('Mode: default');
  expect(chat.info()['permissionModes']).toEqual(['default', 'plan']);
  expect(chat.info()['efforts']).toEqual([
    { id: 'low', name: 'Low' },
    { id: 'high', name: 'High' },
  ]);

  chat.tell('chat.setMode', { permissionMode: 'plan' });
  chat.tell('chat.setEffort', { effort: 'high' });
  await chat.turn('mode?');
  expect(chat.lastText()).toBe('Mode: plan');
  await chat.turn('effort?');
  expect(chat.lastText()).toBe('Effort: high');

  await chat.turn('meta please');
  expect(chat.of('turn').at(-1)).toMatchObject({
    outcome: 'completed',
    costUsd: 0.25,
    inputTokens: 100,
    outputTokens: 20,
    contextTokens: 1500,
    contextWindow: 200_000,
  });
  await expect.poll(() => chat.info()['title']).toBe('Kit renamed this');
  await expect.poll(() => chat.info()['context']).toEqual({ tokens: 1500, window: 200_000 });
  const commands = list(await call(chat.ws, { t: 'session.commands', sessionId: chat.id }));
  expect(commands.find((c) => c['name'] === 'kit-hello')).toMatchObject({ description: 'Says hello' });
});

test('a server the harness leaves running is the chat’s preview, and stops alone', async ({ daemon }) => {
  await install(daemon, 'kit-echo');
  const chat = await Chat.open(daemon, 'kit');
  await chat.turn('serve please');
  const serve = tool(chat, 'Serve');
  // Past its turn: it runs in the background, and can be stopped alone.
  expect(serve).toMatchObject({
    status: 'running',
    stoppable: true,
    detail: { type: 'command', command: 'kit serve', background: true },
  });
  const port = Number(/listening on (\d+)/.exec(String(serve['output']))?.[1]);
  expect(chat.lastText()).toBe(`Serving on ${port}.`);
  await expect.poll(() => previews(chat), { timeout: 15_000 }).toContain(port);

  await call(chat.ws, { t: 'chat.stopTask', sessionId: chat.id, itemId: serve['id'] });
  const stopped = await chat.item({ id: serve['id'], status: 'done' });
  expect(stopped['output']).toContain('stopped');
  await expect.poll(() => previews(chat), { timeout: 15_000 }).not.toContain(port);
  await chat.settled('idle');
});

test('its past conversations are in All chats, and a side chat continues one', async ({ daemon }) => {
  await install(daemon, 'kit-echo');
  const chat = await Chat.open(daemon, 'kit');
  await chat.turn('remember the lighthouse');
  const past = list(await call(chat.ws, { t: 'history.list', agent: 'kit' }));
  expect(past.find((h) => h['title'] === 'remember the lighthouse')).toMatchObject({
    agent: 'kit',
    agentName: 'Kit Echo',
    messageCount: 1,
  });

  const side = await Chat.open(daemon, 'kit', chat.folder, { forkOf: chat.id });
  await side.turn('what came before');
  expect(side.lastText()).toBe('Before this you said: "remember the lighthouse"');
});

test('web code sees a chat’s live status and model, and a call’s detail, images and stop', async ({
  phone,
  daemon,
}) => {
  await install(daemon, 'kit-echo', 'inspector');
  await newChat(phone, 'kit');
  await send(phone, 'rich please');
  await waitTurn(phone, 1);
  const chatTag = phone.testId('inspector-chat');
  await expect(chatTag).toHaveAttribute('data-status', 'idle');
  await expect(chatTag).toHaveAttribute('data-model', 'echo-1');

  // A call drawn by the mod, with the app's own renderers.
  const lint = phone.testId('inspector-lint');
  await expect(lint).toHaveAttribute('data-detail', 'diff');
  await expect(lint).toHaveAttribute('data-images', '1');
  await expect(lint).toHaveAttribute('data-stoppable', 'false');
  await expect(lint.getByTestId('diff-view')).toContainText('const a = 1;');
  await expect(lint.getByTestId('mod-code')).toContainText('"semi": true');
  await expect(lint.locator('.md strong')).toHaveText('Lint');
  await expect(lint).toContainText('1 problem fixed');
  // ANSI colors drawn as colors, not as escape codes.
  await expect(lint.locator('span[style*="ansi-1"]')).toHaveText('1 problem');
  await expect(lint.locator('img')).toHaveCount(1);
  // The other calls, drawn by the app from their details.
  await expect(phone.page.getByRole('button', { name: 'Release plan' })).toBeVisible();
  await expect(phone.testId('todo-list')).toContainText('Write the fix');
  await phone.page.getByRole('button', { name: /edited 1 file/ }).click();
  await expect(phone.page.locator('[data-testid="chat-item-tool"][data-tool="Edit"]')).toContainText('+2');

  // The status follows the turn: running until it is stopped, then idle again.
  await send(phone, 'hang please');
  await expect(chatTag).toHaveAttribute('data-status', 'running');
  await phone.testId('composer-stop').click();
  await waitTurn(phone, 2, 'interrupted');
  await expect(chatTag).toHaveAttribute('data-status', 'idle');

  // A server left running: the mod's view stops it.
  await send(phone, 'serve please');
  await waitTurn(phone, 3);
  const serve = phone.testId('inspector-serve');
  await expect(serve).toHaveAttribute('data-status', 'running');
  await expect(serve).toHaveAttribute('data-background', 'true');
  await expect(serve).toHaveAttribute('data-stoppable', 'true');
  await serve.getByRole('button', { name: 'Stop the server' }).click();
  await expect(serve).toHaveAttribute('data-status', 'done');
  await expect(serve).toHaveAttribute('data-stoppable', 'false');
  await expect(serve).toContainText('stopped');
});
