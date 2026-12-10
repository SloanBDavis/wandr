/**
 * What the built-in harness adapters make of their agents' background work, sub-agents
 * and streamed output, as items: Claude Code's commands and sub-agents in the background
 * (live and replayed), Codex's sub-agent threads and long command output, Pi's questions,
 * how full the context is during a turn, the MCP servers each agent is given, and the
 * tool output Cursor's hooks pass on. Driven over a raw websocket against the scripted fakes.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Chat, type Item } from '../lib/chat.ts';
import type { Daemon } from '../lib/daemon.ts';
import { expect, test } from '../lib/fixtures.ts';
import { parse, record } from '../lib/json.ts';
import { call, latestSessions, list } from '../lib/protocol.ts';
import { WsClient } from '../lib/ws.ts';

const CURSOR_DIR = mkdtempSync(join(tmpdir(), 'wandr-e2e-cursor-tools-'));
test.afterAll(() => rmSync(CURSOR_DIR, { recursive: true, force: true }));
test.use({ daemonOptions: { env: { WANDR_CURSOR_DIR: CURSOR_DIR, WANDR_CURSOR_POLL_MS: '150' } } });

/** The chat's tool items named `name`. */
const tools = (chat: Chat, name: string): Item[] => chat.of('tool').filter((i) => i['name'] === name);

/** A tool item's output, '' when it has none. */
const outputOf = (i: Item): string => (typeof i['output'] === 'string' ? i['output'] : '');

/** Every state an item went through, in order (chat.item frames). */
function history(chat: Chat, id: unknown): Item[] {
  return chat.ws.frames
    .filter((f) => f.t === 'chat.item' && f['sessionId'] === chat.id)
    .map((f) => record(f['item']))
    .filter((i) => i['id'] === id);
}

/** Waits until `cond` holds for the chat's items (the caller's expect says what is missing). */
async function until(chat: Chat, cond: () => boolean, ms = 20_000): Promise<void> {
  await chat.ws.until(cond, ms).catch(() => undefined);
}

/**
 * The same conversation, opened anew from the agent's own files: the chat is deleted, and a
 * new one resumes the agent's session (found in "All chats" by `text`), replaying it.
 */
async function resumed(
  daemon: Daemon,
  chat: Chat,
  agent: string,
  folder: string,
  text: string,
): Promise<Chat> {
  await call(chat.ws, { t: 'session.delete', sessionId: chat.id });
  const found = list(await call(chat.ws, { t: 'history.list', query: { text } }));
  const entry = found.find((e) => e['agent'] === agent && e['sessionId'] === undefined);
  expect(entry, `"${text}" in All chats`).toBeDefined();
  chat.close();
  return Chat.open(daemon, agent, folder, { resumeId: entry?.['resumeId'] });
}

/** Items nested in an item that is not there. */
function orphans(items: Item[]): Item[] {
  const ids = new Set(items.map((i) => i['id']));
  return items.filter((i) => typeof i['parentId'] === 'string' && !ids.has(i['parentId']));
}

// ------------------------------------------------------------------ Claude Code

test('claude: a background command that fails says how it exited, live and replayed', async ({ daemon }) => {
  const chat = await Chat.open(daemon, 'claude', daemon.folder('bg-exit'));
  await chat.send('start a broken build in the background');
  await chat.turns(1);
  const card = await chat.item({ kind: 'tool', name: 'Bash', status: 'error' });
  expect(card['detail']).toMatchObject({ type: 'command', background: true, exitCode: 2 });
  // Running, it never claimed an exit code: the call that started it only said where its output goes.
  const running = history(chat, card['id']).filter((i) => i['status'] === 'running');
  expect(running.length).toBeGreaterThan(0);
  for (const i of running) expect(record(i['detail'] ?? {})['exitCode']).toBeUndefined();
  expect(String(card['output'])).toContain('No rule to make target');

  const again = await resumed(daemon, chat, 'claude', 'bg-exit', 'broken build');
  await until(again, () => tools(again, 'Bash')[0]?.['status'] === 'error');
  expect(tools(again, 'Bash')[0]).toMatchObject({
    status: 'error',
    detail: { type: 'command', background: true, exitCode: 2 },
  });
  again.close();
});

test('claude: a background command stopped while it is asked about ends with the turn', async ({
  daemon,
}) => {
  const chat = await Chat.open(daemon, 'claude');
  await chat.send('start a guarded watcher');
  await chat.item({ kind: 'permission', status: 'pending' });
  chat.tell('chat.interrupt');
  expect(await chat.turns(1)).toEqual(['interrupted']);
  // It never started, so nothing will say it ended: not left running.
  await until(chat, () => tools(chat, 'Bash')[0]?.['status'] === 'error');
  expect(tools(chat, 'Bash')[0]).toMatchObject({ status: 'error' });
  await chat.settled('idle');
  chat.close();
});

test('claude: a sub-agent streams its answer inside its card', async ({ daemon }) => {
  const chat = await Chat.open(daemon, 'claude');
  await chat.send('ask a streaming helper');
  await chat.turns(1);
  const task = tools(chat, 'Task')[0];
  const report = chat.of('text').find((i) => i['parentId'] === task?.['id']);
  expect(report).toMatchObject({ streaming: false });
  expect(String(report?.['text'])).toContain('a README that explains how to run it.');
  // It came word by word, as the main thread's answers do.
  const pieces = chat.ws.frames.filter((f) => f.t === 'chat.delta' && f['itemId'] === report?.['id']);
  expect(pieces.length).toBeGreaterThan(5);
  const firstShown = history(chat, report?.['id'])[0];
  expect(firstShown).toMatchObject({ streaming: true, parentId: task?.['id'] });
  chat.close();
});

test('claude: a sub-agent in the background reports what it said last, live and replayed', async ({
  daemon,
}) => {
  const chat = await Chat.open(daemon, 'claude', daemon.folder('bg-agent'));
  await chat.send('start a helper in the background');
  await chat.turns(1);
  await until(chat, () => tools(chat, 'Task')[0]?.['status'] === 'done');
  const card = tools(chat, 'Task')[0];
  expect(card).toMatchObject({ status: 'done', output: 'There are 3 files.' });
  for (const state of history(chat, card?.['id'])) expect(outputOf(state)).not.toContain('Async agent');
  await chat.turns(2);

  const again = await resumed(daemon, chat, 'claude', 'bg-agent', 'helper in the background');
  await until(again, () => tools(again, 'Task')[0]?.['status'] === 'done' && tools(again, 'Bash').length > 0);
  const replayed = tools(again, 'Task')[0];
  expect(replayed).toMatchObject({ status: 'done', output: 'There are 3 files.' });
  expect(tools(again, 'Bash')[0]).toMatchObject({ parentId: replayed?.['id'] });
  expect(JSON.stringify(again.items())).not.toContain('Async agent launched');
  again.close();
});

test('claude: a message to a sub-agent at work leaves its card the one that ends with it', async ({
  daemon,
}) => {
  const chat = await Chat.open(daemon, 'claude');
  await chat.send('start a helper woken by a message');
  await chat.turns(1);
  await until(chat, () => tools(chat, 'Task')[0]?.['status'] === 'done');
  expect(tools(chat, 'Task')[0]).toMatchObject({ status: 'done', output: 'Counted again: 3 files.' });
  expect(chat.of('tool').find((i) => i['status'] === 'running')).toBeUndefined();
  chat.close();
});

test('claude: a long conversation replayed in part keeps each sub-agent with its card', async ({
  daemon,
}) => {
  const folder = daemon.folder('long-replay');
  const cwd = join(daemon.userHome, folder);
  const id = 'a1b2c3d4-0000-4000-8000-00000000c1a0';
  const dir = join(daemon.userHome, '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(join(dir, id, 'subagents'), { recursive: true });
  const ts = new Date().toISOString();
  const lines: Array<Record<string, unknown>> = [];
  let parent: string | null = null;
  const add = (e: Record<string, unknown>): void => {
    const uuid = `u${lines.length}`;
    lines.push({ ...e, uuid, parentUuid: parent, isSidechain: false, cwd, sessionId: id, timestamp: ts });
    parent = uuid;
  };
  add({ type: 'user', message: { role: 'user', content: 'look around, then talk a lot' } });
  add({
    type: 'assistant',
    message: {
      id: 'm-task',
      role: 'assistant',
      content: [
        { type: 'tool_use', id: 'toolu_task', name: 'Task', input: { description: 'Look', prompt: 'Look.' } },
      ],
    },
  });
  add({
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'toolu_task', content: 'Looked.' }],
    },
    toolUseResult: { status: 'completed', agentId: 'sub1' },
  });
  // Far more than a chat replays: the sub-agent's 600 notes come after these in the replay.
  for (let n = 0; n < 1600; n++)
    add({
      type: 'assistant',
      message: { id: `m${n}`, role: 'assistant', content: [{ type: 'text', text: `note ${n}` }] },
    });
  writeFileSync(join(dir, `${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  let subParent: string | null = null;
  const sub = Array.from({ length: 600 }, (_, n) => {
    const e = {
      type: 'assistant',
      uuid: `s${n}`,
      parentUuid: subParent,
      isSidechain: true,
      agentId: 'sub1',
      message: { id: `sm${n}`, role: 'assistant', content: [{ type: 'text', text: `sub note ${n}` }] },
      timestamp: ts,
    };
    subParent = e.uuid;
    return JSON.stringify(e);
  });
  writeFileSync(join(dir, id, 'subagents', 'agent-sub1.jsonl'), sub.join('\n') + '\n');
  writeFileSync(
    join(dir, id, 'subagents', 'agent-sub1.meta.json'),
    JSON.stringify({ toolUseId: 'toolu_task' }),
  );

  const chat = await Chat.open(daemon, 'claude', folder, { resumeId: id });
  await until(chat, () => chat.of('text').some((i) => i['text'] === 'note 1599'));
  const items = chat.items();
  expect(items.some((i) => i['text'] === 'note 1599')).toBe(true);
  expect(items.length).toBeLessThanOrEqual(2001);
  expect(orphans(items)).toEqual([]);
  chat.close();
});

// ------------------------------------------------------------------------ Codex

test('codex: a sub-agent the turn did not wait for streams on and ends with its thread', async ({
  daemon,
}) => {
  const chat = await Chat.open(daemon, 'codex');
  await chat.send('hand off to a helper and move on');
  await chat.turns(1);
  const card = tools(chat, 'Task')[0];
  expect(card).toMatchObject({ status: 'running' });
  await until(chat, () => tools(chat, 'Task')[0]?.['status'] === 'done');
  expect(tools(chat, 'Task')[0]).toMatchObject({
    status: 'done',
    output: 'The README explains how to install and run the app.',
  });
  const said = chat.of('text').find((i) => i['parentId'] === card?.['id']);
  expect(said).toMatchObject({
    streaming: false,
    text: 'The README explains how to install and run the app.',
  });
  expect(
    chat.ws.frames.filter((f) => f.t === 'chat.delta' && f['itemId'] === said?.['id']).length,
  ).toBeGreaterThan(3);
  chat.close();
});

test('codex: a resumed conversation shows what its sub-agent did inside its card', async ({ daemon }) => {
  const chat = await Chat.open(daemon, 'codex', daemon.folder('codex-sub-resume'));
  expect(await chat.turn('start a sub-agent for the heron')).toBe('completed');
  const again = await resumed(daemon, chat, 'codex', 'codex-sub-resume', 'heron');
  await until(again, () => again.of('text').some((i) => i['text'] === 'Two entries: README.md and src.'));
  const card = tools(again, 'Task')[0];
  expect(card).toMatchObject({ status: 'done', output: 'Two entries: README.md and src.' });
  expect(tools(again, 'Bash')[0]).toMatchObject({ parentId: card?.['id'], status: 'done' });
  expect(again.of('text').find((i) => i['parentId'] === card?.['id'])).toMatchObject({
    text: 'Two entries: README.md and src.',
  });
  // The wait for it is part of its card, not a row of its own.
  expect(tools(again, 'Sub-agents')).toEqual([]);
  again.close();
});

test('codex: long command output is cut once, keeping its head and its tail', async ({ daemon }) => {
  const chat = await Chat.open(daemon, 'codex');
  await chat.turn('print a huge log');
  const card = tools(chat, 'Bash')[0];
  const output = String(card?.['output']);
  expect(card).toMatchObject({ status: 'done', outputTruncated: true });
  expect(output.match(/characters omitted/g)).toHaveLength(1);
  expect(output.startsWith('line 1 x')).toBe(true);
  expect(output.endsWith(`line 500 ${'x'.repeat(90)}\n`)).toBe(true);
  // While it ran, too.
  for (const state of history(chat, card?.['id']))
    expect((outputOf(state).match(/characters omitted/g) ?? []).length).toBeLessThanOrEqual(1);
  chat.close();
});

for (const [agent, say] of [
  ['codex', 'report usage as you go'],
  ['pi', 'run tests'],
] as const) {
  test(`${agent}: how full the context is shows during the turn`, async ({ daemon }) => {
    const chat = await Chat.open(daemon, agent);
    await chat.send(say);
    await until(chat, () => chat.info()['context'] !== undefined);
    // Before the turn ended.
    expect(chat.info()['context']).toBeDefined();
    expect(chat.of('turn')).toEqual([]);
    await chat.turns(1);
    chat.close();
  });

  test(`${agent}: it is given wandr's MCP servers`, async ({ daemon }) => {
    const chat = await Chat.open(daemon, agent);
    await chat.turn('list your mcp servers');
    expect(chat.lastText()).toContain('MCP servers: wandr');
    chat.close();
  });
}

// --------------------------------------------------------------------------- Pi

test('pi: an answered question keeps its choices', async ({ daemon }) => {
  const chat = await Chat.open(daemon, 'pi');
  await chat.send('ask me something');
  const q = await chat.item({ kind: 'question', status: 'pending' });
  const question = String(list(q['questions'])[0]?.['question']);
  chat.tell('chat.answer', { itemId: q['id'], answers: { [question]: 'SQLite' } });
  await chat.turns(1);
  const answered = await chat.item({ kind: 'question', status: 'answered' });
  expect(list(answered['questions'])[0]?.['options']).toEqual([{ label: 'Postgres' }, { label: 'SQLite' }]);
  expect(chat.lastText()).toContain('You picked SQLite.');
  chat.close();
});

// ----------------------------------------------------------------------- Cursor

/** Posts one Cursor hook event to the daemon, as its hook script does. */
async function cursorHook(daemon: Daemon, conv: string, event: string, input: Record<string, unknown>) {
  const c = record(parse(readFileSync(join(daemon.home, 'control.json'), 'utf8')));
  const res = await fetch(`http://127.0.0.1:${String(c['port'])}/_control/cursor/${event}`, {
    method: 'POST',
    headers: { 'x-wandr-control': String(c['token']), 'content-type': 'application/json' },
    body: JSON.stringify({
      conversation_id: conv,
      workspace_roots: [daemon.project],
      hook_event_name: event,
      ...input,
    }),
  });
  expect(res.ok).toBe(true);
}

test('cursor: tool output is read as Cursor encodes it, and a background command runs until its process ends', async ({
  daemon,
}) => {
  const ws = await WsClient.connect(daemon, await daemon.pairToken());
  const conv = `conv-tools-${Date.now().toString(36)}`;
  await cursorHook(daemon, conv, 'beforeSubmitPrompt', { generation_id: 'g1', prompt: 'check the build' });
  await ws.until(() => latestSessions(ws).some((s) => s['agent'] === 'cursor-app'));
  const id = String(latestSessions(ws).find((s) => s['agent'] === 'cursor-app')?.['id']);
  ws.send({ t: 'sub', sessionId: id });
  await ws.waitFor((f) => f.t === 'chat.snapshot' && f['sessionId'] === id);
  const item = (toolId: string): Item | undefined =>
    ws.frames
      .filter((f) => f.t === 'chat.item' && f['sessionId'] === id)
      .map((f) => record(f['item']))
      .findLast((i) => i['id'] === `cursor-tool:${toolId}`);

  await cursorHook(daemon, conv, 'postToolUse', {
    generation_id: 'g1',
    tool_name: 'Shell',
    tool_use_id: 'sh1',
    tool_input: { command: 'npm test\n  --verbose' },
    tool_output: JSON.stringify({ output: 'line1\nline2\n', exitCode: 1 }),
  });
  await ws.until(() => item('sh1') !== undefined);
  expect(item('sh1')).toMatchObject({
    name: 'Bash',
    title: 'npm test …',
    status: 'error',
    output: 'line1\nline2\n',
    detail: { type: 'command', exitCode: 1 },
  });

  const sleeper = spawn('sleep', ['2'], { stdio: 'ignore' });
  await cursorHook(daemon, conv, 'postToolUse', {
    generation_id: 'g1',
    tool_name: 'Shell',
    tool_use_id: 'sh2',
    tool_input: { command: 'npm run dev', is_background: true },
    tool_output: JSON.stringify({ shell_id: 7, pid: sleeper.pid }),
  });
  await ws.until(() => item('sh2') !== undefined);
  expect(item('sh2')).toMatchObject({ status: 'running', detail: { background: true } });
  expect(item('sh2')?.['output']).toBeUndefined();
  await ws.until(() => item('sh2')?.['status'] === 'done', 10_000);

  await cursorHook(daemon, conv, 'postToolUse', {
    generation_id: 'g1',
    tool_name: 'Agent',
    tool_use_id: 'ag1',
    tool_input: { description: 'Find the flaky test', prompt: 'Look for the flaky test.' },
    tool_output: 'The flaky test is in auth.spec.ts.',
  });
  await ws.until(() => item('ag1') !== undefined);
  expect(item('ag1')).toMatchObject({ name: 'Task', title: 'Find the flaky test' });
  ws.close();
});
