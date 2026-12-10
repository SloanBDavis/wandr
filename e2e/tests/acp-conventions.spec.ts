/**
 * What any ACP agent gets from wandr, played by the scripted ACP fake: wandr's MCP servers
 * on session/new, a client terminal's output that came before the call named it, and
 * wandr's conventions for agents that speak them (docs/mods.md, "ACP agents"): what an
 * agent says of itself in `initialize`, calls nested under the call that owns them,
 * background work that stops alone (`_wandr/stop_task`, here with a toolCallId far longer
 * than an item id may be) and messages steered into a running turn (`_wandr/steer`).
 * The agent `conv` is an agents.json entry running the fake with FAKE_ACP_WANDR=1.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Chat, type Item } from '../lib/chat.ts';
import { REPO, type Daemon } from '../lib/daemon.ts';
import { record } from '../lib/json.ts';
import { call, list } from '../lib/protocol.ts';
import { expect, test } from '../lib/fixtures.ts';

const FAKE = join(REPO, 'e2e/fakes/fake-acp.mjs');
test.use({ daemonOptions: { env: { WANDR_GEMINI_BIN: FAKE } } });

let configured = false;

/** The `conv` agent (and `tuned`, which only agents.json describes), once per daemon. */
async function agents(daemon: Daemon): Promise<void> {
  if (configured) return;
  writeFileSync(
    join(daemon.home, 'agents.json'),
    JSON.stringify({
      agents: [
        { id: 'conv', name: 'Conventions', command: FAKE, env: { FAKE_ACP_WANDR: '1' } },
        {
          id: 'tuned',
          name: 'Tuned Agent',
          command: FAKE,
          shortName: 'Tuned',
          monogram: 'Tu',
          promptsAnytime: true,
          stopsBackground: true,
          loginArgs: ['login'],
          artifactRoots: ['/', '~/'],
        },
      ],
    }),
  );
  await daemon.restart();
  configured = true;
}

/** The agents the host lists, as a fresh `host.info` says. */
async function catalog(chat: Chat): Promise<Item[]> {
  return list(record(await call(chat.ws, { t: 'host.info' }))['agentCatalog']);
}

test('an agent is opened with wandr’s MCP servers', async ({ daemon }) => {
  const chat = await Chat.open(daemon, 'gemini');
  expect(await chat.turn('which mcp servers do you have')).toBe('completed');
  const said = list(JSON.parse(chat.lastText().replace(/^MCP servers: /, '')));
  expect(said).toContainEqual(expect.objectContaining({ name: 'wandr', env: ['WANDR_HOME', 'WANDR_CHAT'] }));
  chat.close();
});

test('a command that ended before its call named the terminal still shows what it printed', async ({
  daemon,
}) => {
  const chat = await Chat.open(daemon, 'gemini');
  expect(await chat.turn('run a fast terminal')).toBe('completed');
  expect(chat.lastText()).toBe('The command exited with 3.');
  const tool = await chat.item({ kind: 'tool', name: 'Bash' });
  expect(tool['status']).toBe('error');
  expect(String(tool['output'])).toContain('early bird été');
  chat.close();
});

test('what an agents.json entry and the agent itself say of it reach the app', async ({ daemon }) => {
  await agents(daemon);
  const chat = await Chat.open(daemon, 'conv');
  expect(await chat.turn('hello')).toBe('completed');
  const tuned = (await catalog(chat)).find((a) => a['id'] === 'tuned');
  expect(tuned).toMatchObject({
    shortName: 'Tuned',
    monogram: 'Tu',
    stopsBackground: true,
    stepMessages: true,
  });
  // `conv` said its short name, and that it takes messages into a running turn, as it started.
  await expect
    .poll(async () => (await catalog(chat)).find((a) => a['id'] === 'conv'))
    .toMatchObject({ shortName: 'Conv', stepMessages: true });
  chat.close();
});

test('calls and messages that name their parent call go in its card; its last message is its report', async ({
  daemon,
}) => {
  await agents(daemon);
  const chat = await Chat.open(daemon, 'conv');
  expect(await chat.turn('start a nested helper')).toBe('completed');
  const task = await chat.item({ kind: 'tool', name: 'Task' });
  expect(task).toMatchObject({ title: 'Research the parser', status: 'done' });
  expect(String(task['output'])).toBe('The parser drops rows with a timezone.');
  const inside = chat.items().filter((i) => i['parentId'] === task['id']);
  expect(inside.map((i) => i['kind'])).toEqual(['tool', 'text']);
  expect(inside[0]).toMatchObject({ title: 'timezone', status: 'done' });
  // Only the agent's own words are in the chat itself.
  expect(
    chat
      .of('text')
      .filter((t) => t['parentId'] === undefined)
      .map((t) => t['text']),
  ).toEqual(['The helper is done.']);
  chat.close();
});

test('background work with a very long call id runs on after its turn and stops alone', async ({
  daemon,
}) => {
  await agents(daemon);
  const chat = await Chat.open(daemon, 'conv');
  await chat.send('start the long call id watcher');
  const tool = await chat.item({ kind: 'tool', name: 'Bash', status: 'running' });
  // The agent's id (over 300 characters) is not the item's: that one stays short.
  expect(String(tool['id']).length).toBeLessThanOrEqual(128);
  expect(tool).toMatchObject({ stoppable: true, detail: { type: 'command', background: true } });
  await call(chat.ws, { t: 'chat.stopTask', sessionId: chat.id, itemId: tool['id'] });
  await chat.item({ kind: 'tool', id: tool['id'], status: 'error' });
  expect(await chat.turns(1)).toEqual(['completed']);
  expect(chat.of('text').map((t) => t['text'])).toContain('The watcher stopped.');
  expect(chat.of('tool')).toHaveLength(1);
  chat.close();
});

test('a message sent while it works is steered into the running turn', async ({ daemon }) => {
  await agents(daemon);
  const chat = await Chat.open(daemon, 'conv');
  await chat.send('work slowly');
  await chat.item({ kind: 'text', text: 'Step 1 done. ' });
  // Not queued until the turn ends: the agent takes it at its next step, and goes on.
  await chat.send('also check the docs');
  expect(await chat.turns(2)).toEqual(['completed', 'completed']);
  // One session/prompt, two turns: the second is the steered message's.
  expect(chat.story().filter((s) => !s.startsWith('('))).toEqual(['work slowly', 'also check the docs']);
  const said = chat
    .of('text')
    .map((t) => String(t['text']))
    .join('');
  expect(said).toContain('Noted: also check the docs.');
  expect(said).toContain('All steps done.');
  await chat.settled('idle');
  chat.close();
});
