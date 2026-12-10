/**
 * What the session list says, over the websocket: a message sent to an idle chat
 * is never shown waiting, the queue says whether it waits for the user, titles
 * are the start of the first message, a client that asks gets only what changed
 * in the list, and the computer's setting for turn snapshots.
 */
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { Chat } from '../lib/chat.ts';
import type { Daemon } from '../lib/daemon.ts';
import { REPO } from '../lib/daemon.ts';
import { expect, test } from '../lib/fixtures.ts';
import { record } from '../lib/json.ts';
import { call, list } from '../lib/protocol.ts';
import { WsClient } from '../lib/ws.ts';

const FAKE = join(REPO, 'e2e/fakes/fake-acp.mjs');
test.use({ daemonOptions: { env: { WANDR_GEMINI_BIN: FAKE, WANDR_LOG: 'debug' } } });

/** `HOME/<name>` as a repository with one commit. */
function repo(daemon: Daemon, name: string): string {
  const folder = daemon.folder(name);
  const git = (...args: string[]): string =>
    execFileSync('git', args, { cwd: join(daemon.userHome, folder), encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-q', '--allow-empty', '-m', 'first');
  return folder;
}

/** Every state of the chat that any `sessions` push on this connection carried. */
function pushed(chat: Chat): Array<Record<string, unknown>> {
  return chat.ws.frames
    .filter((f) => f.t === 'sessions')
    .flatMap((f) => list(f['sessions']).filter((s) => s['id'] === chat.id));
}

test('a message sent to an idle chat is never shown waiting: the chat runs at once', async ({ daemon }) => {
  const chat = await Chat.open(daemon, 'claude', repo(daemon, 'idle-send'), {
    permissionMode: 'bypassPermissions',
  });
  for (const text of ['hello', 'edit file', 'hello again']) {
    // oxlint-disable-next-line no-await-in-loop -- one turn after another
    expect(await chat.turn(text)).toBe('completed');
    // oxlint-disable-next-line no-await-in-loop -- see above
    await chat.status('idle');
  }
  expect(pushed(chat).filter((s) => s['queued'] !== undefined)).toEqual([]);
  expect(chat.statuses()).toContain('running');
  // The snapshot is still right: the turn that edited says what it changed.
  await expect.poll(() => record(chat.of('turn')[1]?.['changes'] ?? {})['files']).toBe(1);
  chat.close();
});

test('the queue says whether it waits for the user', async ({ daemon }) => {
  const chat = await Chat.open(daemon, 'gemini');
  await chat.send('a long answer please');
  await expect.poll(() => chat.of('text').length).toBeGreaterThan(0);
  const b = await chat.send('then this');
  await chat.queued([b]);
  // It goes out by itself: said in so many words, not left to the status.
  expect(chat.info()['queueHeld']).toBe(false);
  chat.tell('chat.interrupt');
  await chat.turns(1);
  // Held from the stop on, so a push from before the turn ended may say so while the chat
  // still runs: the chat comes to rest with its queue held, both in one push.
  await expect
    .poll(() => {
      const info = chat.info();
      return { status: info['status'], queueHeld: info['queueHeld'] };
    })
    .toEqual({ status: 'idle', queueHeld: true });
  chat.tell('chat.sendQueued');
  expect(await chat.turns(2)).toEqual(['interrupted', 'completed']);
  await expect.poll(() => chat.info()['queueHeld']).toBeUndefined();
  chat.close();
});

test('a chat is titled with the start of its first message, cut after a word', async ({ daemon }) => {
  const chat = await Chat.open(daemon, 'gemini');
  await chat.turn(
    'please look through the sidebar code and see if you can find any of these pain areas we can fix',
  );
  await expect
    .poll(() => chat.info()['title'])
    .toBe('please look through the sidebar code and see if you can…');
  chat.close();
});

test('a client that asks gets the list once, then only what changed', async ({ daemon }) => {
  const ws = await WsClient.open(daemon);
  ws.send({ t: 'hello', v: 1, token: await daemon.pairToken(), sessionUpdates: true });
  await ws.waitFor((f) => f.t === 'sessions');
  const updates = (): Array<Record<string, unknown>> =>
    ws.frames.filter((f) => f.t === 'sessions.update').map(record);

  const info = record(
    await call(ws, {
      t: 'session.create',
      params: { kind: 'agent', agent: 'gemini', cwd: daemon.folder('updates') },
    }),
  );
  const id = String(info['id']);
  await expect
    .poll(() => updates().some((u) => list(u['upsert'] ?? []).some((s) => s['id'] === id)))
    .toBe(true);
  const other = record(
    await call(ws, {
      t: 'session.create',
      params: { kind: 'agent', agent: 'gemini', cwd: daemon.folder('updates-other') },
    }),
  );

  // Once both agents have started and said what they offer, nothing more of the other comes.
  await expect
    .poll(() => updates().some((u) => list(u['upsert'] ?? []).some((s) => s['id'] === other['id'])))
    .toBe(true);
  await new Promise((r) => setTimeout(r, 1500));
  // A turn: the chat's own updates, and none of the other session.
  const from = updates().length;
  ws.send({ t: 'sub', sessionId: id });
  await call(ws, { t: 'chat.send', sessionId: id, text: 'hello' });
  await ws.until(() =>
    updates()
      .slice(from)
      .some((u) => list(u['upsert'] ?? []).some((s) => s['id'] === id && s['status'] === 'idle')),
  );
  const sent = updates()
    .slice(from)
    .flatMap((u) => list(u['upsert'] ?? []));
  expect(sent.length).toBeGreaterThan(0);
  expect(sent.every((s) => s['id'] === id)).toBe(true);

  await call(ws, { t: 'session.delete', sessionId: String(other['id']) });
  const removed = (): unknown[] => updates().flatMap((u) => (Array.isArray(u['remove']) ? u['remove'] : []));
  await expect.poll(() => removed().includes(other['id'])).toBe(true);
  // The whole list came once only.
  expect(ws.frames.filter((f) => f.t === 'sessions')).toHaveLength(1);
  ws.close();
});

test('turn snapshots can be switched off on the computer, and stay so', async ({ daemon }) => {
  const folder = repo(daemon, 'no-snapshots');
  const chat = await Chat.open(daemon, 'claude', folder, { permissionMode: 'bypassPermissions' });
  const host = async (): Promise<Record<string, unknown>> => record(await call(chat.ws, { t: 'host.info' }));
  expect((await host())['settings']).toEqual({ checkpoints: true });

  expect(await call(chat.ws, { t: 'settings.set', settings: { checkpoints: false } })).toEqual({
    checkpoints: false,
  });
  expect(await chat.turn('edit file')).toBe('completed');
  await chat.status('idle');
  await new Promise((r) => setTimeout(r, 1000));
  expect(chat.of('turn')[0]?.['changes']).toBeUndefined();
  const refs = execFileSync('git', ['for-each-ref', 'refs/wandr'], {
    cwd: join(daemon.userHome, folder),
    encoding: 'utf8',
  });
  expect(refs).toBe('');

  await daemon.restart();
  const again = await chat.reopen(daemon);
  expect(record(await call(again.ws, { t: 'host.info' }))['settings']).toEqual({ checkpoints: false });
  await call(again.ws, { t: 'settings.set', settings: { checkpoints: true } });
  expect(await again.turn('edit file again')).toBe('completed');
  await expect.poll(() => record(again.of('turn')[1]?.['changes'] ?? {})['files']).toBe(1);
  again.close();
});

test('an approval or answer reaches an item with a long id', async ({ daemon }) => {
  const chat = await Chat.open(daemon, 'gemini');
  const itemId = `tool:1:${'x'.repeat(1500)}`;
  chat.tell('chat.permission', { itemId, decision: 'allow' });
  chat.tell('chat.answer', { itemId, answers: { a: 'b' } });
  const res = record(await chat.ws.rpc({ t: 'chat.stopTask', id: 'stop-long', sessionId: chat.id, itemId }));
  // Refused as not running, not as a malformed request.
  expect(res).toMatchObject({ ok: false, error: 'It is not running.' });
  expect(chat.ws.frames.filter((f) => f.t === 'error')).toEqual([]);
  chat.close();
});
