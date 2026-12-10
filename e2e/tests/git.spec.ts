/**
 * Git, over the websocket: a chat in a repository learns what each turn
 * changed (TurnItem.changes), and `git.status` / `git.diff` answer for the
 * working tree and for one turn. The agent is the scripted Claude fake, whose
 * "edit file" writes notes.md in the chat's folder.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { Chat } from '../lib/chat.ts';
import type { Daemon } from '../lib/daemon.ts';
import { expect, test } from '../lib/fixtures.ts';
import { record } from '../lib/json.ts';
import { call, callFails, list } from '../lib/protocol.ts';
import { currentId, newChat, openChat, openSidebar, pickFolder, row, send } from '../lib/ui.ts';
import { WsClient } from '../lib/ws.ts';

// Debug logs: a test sees in them when a snapshot was given up.
test.use({ daemonOptions: { env: { WANDR_LOG: 'debug' } } });

/** `HOME/<name>` as a repository with one commit. */
function repo(daemon: Daemon, name: string): string {
  const folder = daemon.folder(name);
  const dir = join(daemon.userHome, folder);
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  writeFileSync(join(dir, 'README.md'), '# Project\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'first');
  return folder;
}

/** The ids of the sessions in the last list this connection got. */
const latestIds = (chat: Chat): string[] => {
  const lists = chat.ws.frames.filter((f) => f.t === 'sessions');
  return list(lists.at(-1)?.['sessions'])
    .map((s) => String(s['id']))
    .toSorted();
};

/** Every session id any list on this connection ever had. */
const seenIds = (chat: Chat): string[] =>
  [
    ...new Set(
      chat.ws.frames
        .filter((f) => f.t === 'sessions')
        .flatMap((f) => list(f['sessions']).map((s) => String(s['id']))),
    ),
  ].toSorted();

/** A Claude chat in `folder` that edits without asking. */
const openIn = (daemon: Daemon, folder: string): Promise<Chat> =>
  Chat.open(daemon, 'claude', folder, { permissionMode: 'bypassPermissions' });

test("each turn says what it changed, and its diff is the turn's own", async ({ daemon }) => {
  const chat = await openIn(daemon, repo(daemon, 'git-turns'));

  // Turn 1 creates notes.md.
  expect(await chat.turn('edit file')).toBe('completed');
  await expect
    .poll(() => record(chat.of('turn')[0]?.['changes'] ?? {}))
    .toEqual({ files: 1, added: 5, removed: 0, checkpoint: expect.any(String) });

  // Turn 2 edits it: its changes are only its own.
  expect(await chat.turn('edit file again')).toBe('completed');
  await expect.poll(() => record(chat.of('turn')[1]?.['changes'] ?? {})['files']).toBe(1);
  const second = record(chat.of('turn')[1]?.['changes']);
  expect(second).toMatchObject({ added: 2, removed: 1 });

  const diff = record(
    await call(chat.ws, {
      t: 'git.diff',
      sessionId: chat.id,
      scope: { kind: 'turn', checkpoint: second['checkpoint'] },
    }),
  );
  const files = list(diff['files']);
  expect(files).toHaveLength(1);
  expect(files[0]).toMatchObject({ path: 'notes.md', kind: 'modified', added: 2, removed: 1 });
  expect(String(files[0]?.['patch'])).toContain('-hello world\n+hello wandr\n+edited by the fake agent\n');

  // The working tree against HEAD has both turns, the file still untracked.
  const status = record(await call(chat.ws, { t: 'git.status', sessionId: chat.id }));
  expect(status).toMatchObject({ branch: 'main', added: 6, removed: 0 });
  expect(status['files']).toEqual([
    { path: 'notes.md', kind: 'untracked', staged: false, added: 6, removed: 0 },
  ]);
  const worktree = record(
    await call(chat.ws, { t: 'git.diff', sessionId: chat.id, scope: { kind: 'worktree' } }),
  );
  expect(worktree).toMatchObject({ added: 6, removed: 0 });
});

test('a turn that changes nothing, and a chat outside a repository, say nothing', async ({ daemon }) => {
  const inRepo = await openIn(daemon, repo(daemon, 'git-quiet'));
  expect(await inRepo.turn('hello')).toBe('completed');

  const outside = await openIn(daemon, daemon.folder('not-a-repo'));
  expect(await outside.turn('edit file')).toBe('completed');
  expect(await call(outside.ws, { t: 'git.status', sessionId: outside.id })).toBeNull();

  // A chat's snapshots are taken one after another: once a later turn's changes (or
  // its end) are in, a late `changes` for the first turn would have come before them.
  expect(await inRepo.turn('edit file')).toBe('completed');
  await expect.poll(() => inRepo.of('turn')[1]?.['changes']).toBeDefined();
  expect(await outside.turn('edit file again')).toBe('completed');
  expect(inRepo.of('turn')[0]?.['changes']).toBeUndefined();
  expect(outside.of('turn').map((t) => t['changes'])).toEqual([undefined, undefined]);
});

test('deleting a chat removes its snapshots from the repository', async ({ daemon }) => {
  const folder = repo(daemon, 'git-delete');
  const chat = await openIn(daemon, folder);
  expect(await chat.turn('edit file')).toBe('completed');
  await expect.poll(() => chat.of('turn')[0]?.['changes']).toBeDefined();
  const refs = (): string =>
    execFileSync('git', ['for-each-ref', '--format=%(refname)', 'refs/wandr'], {
      cwd: join(daemon.userHome, folder),
      encoding: 'utf8',
    });
  expect(refs()).toContain(`refs/wandr/checkpoints/${chat.id}/`);
  await call(chat.ws, { t: 'session.delete', sessionId: chat.id });
  expect(refs()).toBe('');
});

test('the Changes view: a turn’s changes from its chip, everything not committed from the menu', async ({
  newPhone,
}) => {
  const phone = await newPhone();
  await phone.page.goto('/?demo=1#/s/demo-vite');
  const chip = phone.testId('turn-changes');
  // In the turn's footer: how many files, how many lines (a zero count is left out).
  await expect(phone.testId('chat-item-turn').last()).toContainText('3 files');
  await expect(chip).toHaveAccessibleName('Changed 3 files: show them');
  await expect(chip).toContainText('+4');
  await chip.click();
  const view = phone.testId('changes-view');
  await expect(view).toHaveAttribute('data-view', 'turn');
  await expect(phone.testId('git-branch')).toContainText('vite-6');
  const files = phone.testId('git-file');
  await expect(files).toHaveCount(3);
  // A screen reader hears the kind of change in words, not the badge's letter.
  await expect(files.nth(1).locator('button').first()).toHaveAccessibleName(/^Modified: vite\.config\.ts/);
  // A file opens to its diff.
  await files.nth(1).locator('button').click();
  await expect(files.nth(1).getByTestId('diff-view')).toContainText('preprocessorOptions');
  await phone.testId('changes-close').click();
  await expect(phone.testId('changes-sheet')).toHaveCount(0);

  // From the chat's menu, in another repository: everything not committed, a new file too.
  await phone.page.goto('/?demo=1#/s/demo-auth');
  await phone.testId('chat-title').click();
  await phone.testId('menu-changes').click();
  await expect(view).toHaveAttribute('data-view', 'worktree');
  await expect(phone.testId('changes-turn')).toHaveCount(0);
  await expect(files).toHaveCount(3);
  await expect(files.last()).toHaveAttribute('data-path', 'docs/clock-skew.md');
  await expect(phone.testId('changes-summary')).toContainText('3 files');
});

test('outside a repository: no Changes in the menu; a folder that stopped being one says so', async ({
  daemon,
  phone,
}) => {
  // The daemon says whether a chat's folder is in a repository, without running git.
  const plain = await openIn(daemon, daemon.folder('git-plain'));
  await expect.poll(() => plain.info()['repo']).toBe(false);
  await openChat(phone, plain.id);
  await phone.testId('chat-title').click();
  await expect(phone.testId('menu-rename')).toBeVisible();
  await expect(phone.testId('menu-changes')).toHaveCount(0);
  await phone.page.keyboard.press('Escape');

  const folder = repo(daemon, 'git-gone');
  const chat = await openIn(daemon, folder);
  await expect.poll(() => chat.info()['repo']).toBe(true);
  // The repository goes: the chat learns it when a turn ends; a sheet opened before says it plainly.
  rmSync(join(daemon.userHome, folder, '.git'), { recursive: true, force: true });
  await openChat(phone, chat.id);
  await phone.testId('chat-title').click();
  await phone.testId('menu-changes').click();
  await expect(phone.testId('changes-no-repo')).toHaveText("This folder isn't a git repository.");
  await expect(phone.testId('changes-view').getByRole('alert')).toHaveCount(0);
  await phone.testId('changes-close').click();
  expect(await chat.turn('hello')).toBe('completed');
  await expect.poll(() => chat.info()['repo']).toBe(false);
});

test('commit and push over the websocket; the agent drafts in a side chat no one sees', async ({
  daemon,
}) => {
  const folder = repo(daemon, 'git-commit');
  const dir = join(daemon.userHome, folder);
  const remote = join(daemon.userHome, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: dir });
  const chat = await openIn(daemon, folder);
  expect(await chat.turn('edit file')).toBe('completed');

  // The draft comes from a side chat that is never listed (the fake answers with one of its scripts).
  const sessionsBefore = latestIds(chat);
  const draft = record(await call(chat.ws, { t: 'git.draft', sessionId: chat.id, kind: 'commit' }));
  expect(String(draft['text']).length).toBeGreaterThan(0);
  expect(latestIds(chat)).toEqual(sessionsBefore);
  expect(seenIds(chat)).toEqual(sessionsBefore);
  // Its agent worked in plan mode, without wandr's tools (the chat it drafts for has them).
  const started = daemon.agentArgs(folder);
  expect(started).toHaveLength(2);
  const hidden = started.filter((a) => a.join(' ').includes('--permission-mode plan'));
  expect(hidden).toHaveLength(1);
  expect(hidden[0]).not.toContain('--mcp-config');
  expect(started.find((a) => a !== hidden[0])).toContain('--mcp-config');
  // And nothing of it is left in the state folder: every transcript is a listed chat's.
  const transcripts = readdirSync(join(daemon.home, 'transcripts')).map((f) => f.replace(/\.jsonl$/, ''));
  expect(transcripts.filter((id) => !sessionsBefore.includes(id))).toEqual([]);

  const status = record(await call(chat.ws, { t: 'git.commit', sessionId: chat.id, message: 'Add notes' }));
  expect(status['files']).toEqual([]);
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  expect(git('log', '-1', '--format=%s')).toBe('Add notes');
  expect(git('show', '--name-only', '--format=', 'HEAD')).toBe('notes.md');

  const pushed = record(await call(chat.ws, { t: 'git.push', sessionId: chat.id }));
  expect(pushed).toMatchObject({ branch: 'main', upstream: 'origin/main', ahead: 0 });
  expect(execFileSync('git', ['rev-parse', 'main'], { cwd: remote, encoding: 'utf8' }).trim()).toBe(
    git('rev-parse', 'HEAD'),
  );

  // Nothing left to commit: said plainly.
  const err = await call(chat.ws, { t: 'git.commit', sessionId: chat.id, message: 'again' }).catch(
    (e: unknown) => e,
  );
  expect(String(err)).toContain('Nothing to commit');
});

test('a draft whose agent cannot start fails at once, not minutes later', async ({ daemon }) => {
  const folder = repo(daemon, 'git-draft-fails');
  const chat = await openIn(daemon, folder);
  expect(await chat.turn('edit file')).toBe('completed');
  // The chat's agent runs already; the hidden chat's cannot start in this folder now.
  writeFileSync(join(daemon.userHome, folder, 'fail-start'), '');
  const t0 = Date.now();
  const error = await callFails(chat.ws, { t: 'git.draft', sessionId: chat.id, kind: 'commit' });
  expect(error).not.toContain('took too long');
  expect(Date.now() - t0).toBeLessThan(30_000);
});

test('a commit whose hook takes 25 s, from the Changes sheet: the app waits for it, and it commits once', async ({
  daemon,
  phone,
}) => {
  test.setTimeout(90_000);
  const folder = repo(daemon, 'git-slow-hook');
  const dir = join(daemon.userHome, folder);
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  writeFileSync(join(dir, '.git/hooks/pre-commit'), '#!/bin/sh\nsleep 25\n');
  chmodSync(join(dir, '.git/hooks/pre-commit'), 0o755);
  writeFileSync(join(dir, 'new.txt'), 'hello\n');
  const chat = await Chat.open(daemon, 'claude', folder);
  await openChat(phone, chat.id);
  await phone.testId('chat-title').click();
  await phone.testId('menu-changes').click();
  await phone.testId('commit-message').fill('Add new.txt');
  await phone.testId('commit-submit').click();
  // Longer than the app used to wait for any answer (20 s).
  await expect(phone.testId('changes-empty')).toBeVisible({ timeout: 60_000 });
  await expect(phone.testId('commit-error')).toHaveCount(0);
  expect(git('log', '--format=%s')).toBe('Add new.txt\nfirst');
});

test('the Changes view: write the message, commit, push, open a pull request', async ({ newPhone }) => {
  const phone = await newPhone();
  await phone.page.goto('/?demo=1#/s/demo-vite');
  await phone.testId('turn-changes').click();
  await phone.testId('changes-worktree').click();
  // While files are not committed, Commit is the one step: no Push, no pull request.
  await expect(phone.testId('commit-submit')).toHaveText('Commit 3 files');
  await expect(phone.testId('git-push')).toHaveCount(0);
  await expect(phone.testId('pr-open-form')).toHaveCount(0);
  await expect(phone.testId('commit-draft')).toHaveAccessibleName('Write it for me');
  await phone.testId('commit-draft').click();
  await expect(phone.testId('commit-message')).toHaveValue(/^Move the site to Vite 6/);
  await phone.testId('commit-submit').click();
  await expect(phone.testId('changes-empty')).toBeVisible();
  // Then the next step: push (the branch has no upstream yet), then open a pull request.
  await expect(phone.testId('git-push')).toHaveText(/Push vite-6/);
  await expect(phone.testId('pr-open-form')).toHaveCount(0);
  await phone.testId('git-push').click();
  await expect(phone.testId('git-push')).toHaveCount(0);
  await phone.testId('pr-open-form').click();
  // Its own sheet: title, description, Draft, Open.
  const form = phone.testId('pr-sheet');
  await expect(form).toBeVisible();
  await form.getByTestId('pr-draft').click();
  await expect(form.getByTestId('pr-title')).toHaveValue('Move the site to Vite 6');
  await expect(form.getByTestId('pr-as-draft')).not.toBeChecked();
  await form.getByTestId('pr-submit').click();
  await expect(form).toHaveCount(0);
  await expect(phone.testId('git-pr')).toContainText('#52');
  await expect(phone.testId('git-pr')).toContainText('Checks running');
  await expect(phone.testId('pr-open-form')).toHaveCount(0);

  // A branch whose pull request exists shows it, checks and all.
  await phone.testId('changes-close').click();
  await phone.page.goto('/?demo=1#/s/demo-auth');
  await phone.testId('chat-title').click();
  await phone.testId('menu-changes').click();
  await expect(phone.testId('git-pr')).toHaveAttribute('data-checks', 'failing');
  await expect(phone.testId('git-pr')).toContainText('Checks failed');
  // What happens when it needs attention: told to the user, by default; or to the agent.
  const watch = phone.testId('pr-watch');
  await expect(watch).toHaveAttribute('data-mode', 'notify');
  await expect(watch).toContainText('Tell me');
  await watch.click();
  await phone.testId('pr-watch-agent').click();
  await expect(watch).toHaveAttribute('data-mode', 'agent');
  await expect(watch).toContainText('Tell the agent');
  // The demo then shows what that looks like: one notice, and wandr's message as a quiet line.
  await phone.testId('changes-close').click();
  await expect(phone.testId('chat-item-notice').last()).toHaveText(
    'Checks failed on pull request #418 · sent to the agent',
  );
  const note = phone.testId('chat-item-wandr');
  await expect(note).toContainText('Sent to the agent: Checks failed on pull request #418');
  await note.locator('button').click();
  await expect(note.locator('code').first()).toHaveText('gh pr checks 418');
});

test('a chat in a worktree of its own: its own branch and checkout; deleting it keeps uncommitted work', async ({
  daemon,
}) => {
  const folder = repo(daemon, 'git-worktree');
  const original = join(daemon.userHome, folder);
  const chat = await Chat.open(daemon, 'claude', folder, {
    permissionMode: 'bypassPermissions',
    worktree: { name: 'Edit the notes' },
  });
  const w = record(chat.info()['worktree']);
  expect(w).toMatchObject({ branch: 'wandr/edit-the-notes', repo: original });
  expect(chat.info()['cwd']).toBe(w['path']);

  expect(await chat.turn('edit file')).toBe('completed');
  // The agent's edit is in the worktree, not in the checkout it came from.
  expect(existsSync(join(String(w['path']), 'notes.md'))).toBe(true);
  expect(existsSync(join(original, 'notes.md'))).toBe(false);
  const status = record(await call(chat.ws, { t: 'git.status', sessionId: chat.id }));
  expect(status).toMatchObject({ branch: 'wandr/edit-the-notes', root: w['path'] });

  // notes.md is not committed: the worktree stays, and the answer says where.
  const res = record(await call(chat.ws, { t: 'session.delete', sessionId: chat.id }));
  expect(res['worktreeKept']).toBe(w['path']);
  expect(existsSync(String(w['path']))).toBe(true);

  // A clean one goes with its chat; its branch stays.
  const clean = await Chat.open(daemon, 'claude', folder, { worktree: { name: 'Nothing' } });
  const cw = record(clean.info()['worktree']);
  expect(await call(clean.ws, { t: 'session.delete', sessionId: clean.id })).toBeUndefined();
  expect(existsSync(String(cw['path']))).toBe(false);
  expect(
    execFileSync('git', ['branch', '--list', 'wandr/nothing'], { cwd: original, encoding: 'utf8' }),
  ).toContain('wandr/nothing');
});

test('a worktree needs a repository', async ({ daemon }) => {
  const err = await Chat.open(daemon, 'claude', daemon.folder('plain'), { worktree: {} }).catch(
    (e: unknown) => e,
  );
  expect(String(err)).toContain('A worktree needs a folder in a git repository.');
});

test('the folder sheet: Own worktree in a repository gives the chat its own branch, named from the message', async ({
  daemon,
  phone,
}) => {
  // Not offered outside a repository.
  const bar = phone.testId('composer-pickers');
  const empty = phone.testId('new-chat-empty');
  await newChat(phone, 'claude', { folder: daemon.folder('git-ui-plain') });
  await expect(phone.testId('composer-folder')).toContainText('git-ui-plain');
  await expect(bar).toHaveAttribute('data-repo', 'no');
  await phone.testId('composer-folder').click();
  const picker = phone.testId('folder-picker');
  await expect(picker.getByTestId('folder-up')).toBeVisible();
  await expect(picker.getByTestId('folder-worktree')).toHaveCount(0);
  await phone.testId('folder-close').click();
  await expect(picker).toBeHidden();

  const inRepo = repo(daemon, 'git-ui');
  await pickFolder(phone, inRepo, { worktree: true });
  await expect(bar).toHaveAttribute('data-repo', 'yes');
  await expect(empty).toContainText(', in a new worktree');
  // Another folder: the choice does not carry over, there or back here.
  await pickFolder(phone, daemon.folder('git-ui-plain'));
  await expect(bar).toHaveAttribute('data-repo', 'no');
  await expect(empty).not.toContainText('worktree');
  await pickFolder(phone, inRepo);
  await expect(bar).toHaveAttribute('data-repo', 'yes');
  await expect(empty).not.toContainText('worktree');
  // Opened again on the same folder, the sheet shows the choice made.
  await phone.testId('composer-folder').click();
  const sw = picker.getByTestId('folder-worktree');
  await expect(sw).not.toBeChecked();
  await sw.check();
  await picker.getByTestId('folder-choose').click();
  await expect(empty).toContainText(', in a new worktree');
  await phone.testId('composer-folder').click();
  await expect(sw).toBeChecked();
  await picker.getByTestId('folder-choose').click();
  await expect(picker).toBeHidden();
  await send(phone, 'Fix the login page');
  // The title shows the branch without wandr's own prefix.
  await expect(phone.testId('chat-branch')).toHaveText('fix-the-login-page');
  const id = await currentId(phone);
  const ws = await WsClient.connect(daemon, await daemon.pairToken());
  const info = record((await call(ws, { t: 'session.rename', sessionId: id, title: 'Login' })) ?? {});
  expect(record(info['worktree'])['branch']).toBe('wandr/fix-the-login-page');
  ws.close();

  // Deleting it says what happens to the worktree, ignored files and all.
  await openSidebar(phone);
  await row(phone, id).click({ button: 'right' });
  await phone.testId('row-menu').getByTestId('menu-delete').click();
  await expect(phone.testId('delete-dialog')).toContainText(
    'Its worktree is removed unless it has changes not committed, and files git ignores in it go with it.',
  );
});

test('a message the agent takes in the middle of a turn: its own turn says what it changed', async ({
  daemon,
}) => {
  const chat = await openIn(daemon, repo(daemon, 'git-follow'));
  await chat.send('long');
  await expect.poll(() => chat.of('text').length).toBeGreaterThan(0);
  // Claude takes it at once; it becomes the turn after this one.
  await chat.send('edit file');
  expect(await chat.turns(2)).toEqual(['completed', 'completed']);
  await expect
    .poll(() => record(chat.of('turn')[1]?.['changes'] ?? {}))
    .toEqual({ files: 1, added: 5, removed: 0, checkpoint: expect.any(String) });
  expect(chat.of('turn')[0]?.['changes']).toBeUndefined();
});

/** `HOME/<name>` as a repository whose snapshots take about `seconds` (a clean filter that sleeps). */
function slowRepo(daemon: Daemon, name: string, seconds: number): { folder: string; dir: string } {
  const folder = repo(daemon, name);
  const dir = join(daemon.userHome, folder);
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  // A clean filter that takes its time stands in for a repository slow to snapshot.
  writeFileSync(join(dir, '.gitattributes'), '*.slow filter=slow\n');
  git('config', 'filter.slow.clean', `sleep ${seconds}; cat`);
  writeFileSync(join(dir, 'x.slow'), 'one\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'slow');
  // Changed since: every snapshot runs the filter on it.
  writeFileSync(join(dir, 'x.slow'), 'two\n');
  return { folder, dir };
}

test('Stop while the snapshot before a turn is taken: the turn ends there, and nothing runs', async ({
  daemon,
}) => {
  const { folder, dir } = slowRepo(daemon, 'git-slow', 4);
  const chat = await openIn(daemon, folder);

  await chat.send('edit file');
  chat.tell('chat.interrupt');
  // In the transcript at once, and stopped before the agent ever had it.
  expect(await chat.turns(1)).toEqual(['interrupted']);
  expect(chat.story()).toEqual(['edit file', '(interrupted)']);
  await chat.status('idle');
  // The snapshot is given up (it takes longer than its 2 s); nothing goes out after it.
  await expect
    .poll(() => daemon.output.includes(`no checkpoint at the start of a turn in ${chat.id}`))
    .toBe(true);
  // What the daemon sent before it answers this is here once it has.
  await call(chat.ws, { t: 'git.status', sessionId: chat.id });
  expect(chat.story()).toEqual(['edit file', '(interrupted)']);
  expect(chat.info()['queued']).toBeUndefined();
  expect(existsSync(join(dir, 'notes.md'))).toBe(false);
});

test('a slow snapshot does not hold up the message, and its turn shows no changes', async ({ daemon }) => {
  const { folder, dir } = slowRepo(daemon, 'git-slower', 4);
  const chat = await openIn(daemon, folder);

  const sent = Date.now();
  expect(await chat.turn('edit file')).toBe('completed');
  // Long before the snapshot would have been given up.
  expect(Date.now() - sent).toBeLessThan(3000);
  expect(existsSync(join(dir, 'notes.md'))).toBe(true);
  await expect
    .poll(() => daemon.output.includes(`no checkpoint at the start of a turn in ${chat.id}`))
    .toBe(true);
  // Without a start there is nothing to compare its end with.
  expect(chat.of('turn')[0]?.['changes']).toBeUndefined();
});

/** A folder name of its own for each run (a test repeated on the same daemon starts afresh). */
const fresh = (name: string): string => `${name}-${randomUUID().slice(0, 8)}`;

/** Runs git in `dir`; its output. */
const gitIn =
  (dir: string) =>
  (...args: string[]): string =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8' });

/** Writes `text` at `path` under `dir`, making its folders. */
function put(dir: string, path: string, text: string | Uint8Array): void {
  mkdirSync(join(dir, path, '..'), { recursive: true });
  writeFileSync(join(dir, path), text);
}

/** The files of a git.status or git.diff answer, by path. */
const byPath = (answer: unknown): Map<string, Record<string, unknown>> =>
  new Map(list(record(answer)['files']).map((f) => [String(f['path']), f]));

test('status and diff read odd names as they are; an untracked link to a FIFO does not hang them', async ({
  daemon,
}) => {
  const folder = repo(daemon, fresh('git-odd'));
  const dir = join(daemon.userHome, folder);
  const git = gitIn(dir);
  put(dir, 'a.txt', '1\n2\n3\n');
  put(dir, 'gone.txt', 'bye\n');
  put(dir, 'old name.txt', 'one\ntwo\nthree\nfour\nfive\n');
  put(dir, 'img.bin', new Uint8Array([0, 1, 2, 3]));
  put(dir, 'long.txt', '');
  git('add', '-A');
  git('commit', '-q', '-m', 'files');
  put(dir, 'a.txt', '1\nTWO\n3\n4\n');
  rmSync(join(dir, 'gone.txt'));
  git('mv', 'old name.txt', 'new name.txt');
  put(dir, 'staged.txt', 's\n');
  git('add', 'staged.txt');
  put(dir, 'tab\tname.txt', 't\n');
  put(dir, 'café/naïve.txt', 'c1\nc2\n');
  put(dir, 'img.bin', new Uint8Array([0, 9, 9, 9, 9]));
  put(dir, 'pic.bin', new Uint8Array([0, 1, 2]));
  put(dir, 'long.txt', 'line\n'.repeat(40_000));
  execFileSync('mkfifo', [join(dir, 'pipe')]);
  symlinkSync(join(dir, 'pipe'), join(dir, 'link'));
  const index = git('status', '--porcelain');
  const chat = await Chat.open(daemon, 'claude', folder);

  const status = byPath(await call(chat.ws, { t: 'git.status', sessionId: chat.id }));
  expect(status.get('a.txt')).toMatchObject({ kind: 'modified', staged: false, added: 2, removed: 1 });
  expect(status.get('gone.txt')).toMatchObject({ kind: 'deleted', added: 0, removed: 1 });
  expect(status.get('new name.txt')).toMatchObject({ kind: 'renamed', from: 'old name.txt', staged: true });
  expect(status.get('staged.txt')).toMatchObject({ kind: 'added', staged: true, added: 1, removed: 0 });
  expect(status.get('tab\tname.txt')).toMatchObject({ kind: 'untracked', added: 1 });
  expect(status.get('café/naïve.txt')).toMatchObject({ kind: 'untracked', added: 2 });
  expect(status.get('img.bin')).toMatchObject({ kind: 'modified', binary: true });
  // The link is listed, but what it points at is never read.
  expect(status.get('link')).toMatchObject({ kind: 'untracked' });
  expect(status.get('link')?.['added']).toBeUndefined();

  const diff = byPath(
    await call(chat.ws, { t: 'git.diff', sessionId: chat.id, scope: { kind: 'worktree' } }),
  );
  expect(diff.get('a.txt')).toMatchObject({ kind: 'modified', added: 2, removed: 1 });
  expect(String(diff.get('a.txt')?.['patch'])).toMatch(/^@@ -1,3 \+1,4 @@\n 1\n-2\n\+TWO\n/);
  expect(diff.get('gone.txt')).toMatchObject({ kind: 'deleted', removed: 1 });
  expect(diff.get('tab\tname.txt')).toMatchObject({ kind: 'added', added: 1, patch: '@@ -0,0 +1 @@\n+t\n' });
  expect(diff.get('café/naïve.txt')).toMatchObject({ kind: 'added', patch: '@@ -0,0 +1,2 @@\n+c1\n+c2\n' });
  expect(diff.get('pic.bin')).toMatchObject({ kind: 'added', binary: true });
  expect(diff.get('pic.bin')?.['patch']).toBeUndefined();
  // A file too long to send is listed, with its counts, without its hunks.
  expect(diff.get('long.txt')).toMatchObject({ added: 40_000, tooLarge: true });
  expect(diff.get('long.txt')?.['patch']).toBeUndefined();
  // One file, asked for by its odd name.
  const one = await call(chat.ws, {
    t: 'git.diff',
    sessionId: chat.id,
    scope: { kind: 'worktree' },
    path: 'café/naïve.txt',
  });
  expect([...byPath(one).keys()]).toEqual(['café/naïve.txt']);
  // Reading left the index as it was.
  expect(git('status', '--porcelain')).toBe(index);
  chat.close();
});

test('commit: a hook that says no is quoted and the index stays; the hooks run; some files only; a resolved merge', async ({
  daemon,
}) => {
  const folder = repo(daemon, fresh('git-hooks'));
  const dir = join(daemon.userHome, folder);
  const git = gitIn(dir);
  const hook = (name: string, script: string): void => {
    put(dir, `.git/hooks/${name}`, script);
    chmodSync(join(dir, `.git/hooks/${name}`), 0o755);
  };
  put(dir, 'a.txt', '1\n');
  put(dir, 'b.txt', '1\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'files');
  put(dir, 'a.txt', '2\n');
  put(dir, 'b.txt', '2\n');
  git('add', 'b.txt');
  put(dir, 'new.txt', 'n\n');
  const before = git('status', '--porcelain');
  const chat = await Chat.open(daemon, 'claude', folder);
  const commit = (message: string, paths?: string[]): Record<string, unknown> => ({
    t: 'git.commit',
    sessionId: chat.id,
    message,
    ...(paths === undefined ? {} : { paths }),
  });

  // The hook's own last words, and everything staged or not as it was: all files, then some.
  hook('pre-commit', '#!/bin/sh\necho "checking"\necho "lint failed: a.txt"\nexit 1\n');
  expect(await callFails(chat.ws, commit('Change'))).toBe('lint failed: a.txt');
  expect(git('status', '--porcelain')).toBe(before);
  expect(await callFails(chat.ws, commit('Change', ['a.txt', 'new.txt']))).toBe('lint failed: a.txt');
  expect(git('status', '--porcelain')).toBe(before);
  rmSync(join(dir, '.git/hooks/pre-commit'));

  // Some files: the rest, staged or not, stays out. The commit-msg hook runs.
  hook('commit-msg', '#!/bin/sh\necho "$(cat "$1") [hooked]" > "$1"\n');
  await call(chat.ws, commit('  Only a and new  \n', ['a.txt', 'new.txt']));
  expect(git('log', '-1', '--format=%s').trim()).toBe('Only a and new [hooked]');
  expect(git('show', '--name-only', '--format=', 'HEAD').trim().split('\n')).toEqual(['a.txt', 'new.txt']);
  expect(git('status', '--porcelain')).toBe('M  b.txt\n');
  // Everything else, deletions too.
  rmSync(join(dir, 'new.txt'));
  expect(record(await call(chat.ws, commit('The rest')))['files']).toEqual([]);
  expect(git('show', '--name-status', '--format=', 'HEAD').trim().split('\n')).toEqual([
    'M\tb.txt',
    'D\tnew.txt',
  ]);

  // A merge whose conflict was resolved: a merge commit, with both parents.
  git('checkout', '-q', '-b', 'other');
  put(dir, 'a.txt', 'theirs\n');
  git('commit', '-q', '-am', 'theirs');
  git('checkout', '-q', 'main');
  put(dir, 'a.txt', 'ours\n');
  git('commit', '-q', '-am', 'ours');
  expect(spawnSync('git', ['merge', '-q', 'other'], { cwd: dir }).status).toBe(1);
  const conflicted = byPath(await call(chat.ws, { t: 'git.status', sessionId: chat.id }));
  expect(conflicted.get('a.txt')).toMatchObject({ kind: 'conflicted' });
  put(dir, 'a.txt', 'both\n');
  expect(record(await call(chat.ws, commit('Merge other')))['files']).toEqual([]);
  expect(git('log', '-1', '--format=%p').trim().split(' ')).toHaveLength(2);

  // Nothing to commit, and no message, are said plainly.
  expect(await callFails(chat.ws, commit('again'))).toContain('Nothing to commit');
  put(dir, 'a.txt', 'more\n');
  expect(await callFails(chat.ws, commit('   '))).toBe('A commit needs a message.');
  chat.close();
});

test('push: the first sets the upstream; behind says to pull; a remote that turns it down says why', async ({
  daemon,
}) => {
  const folder = repo(daemon, fresh('git-push'));
  const dir = join(daemon.userHome, folder);
  const git = gitIn(dir);
  const remote = join(daemon.root, fresh('push-remote.git'));
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  const chat = await Chat.open(daemon, 'claude', folder);
  const push = { t: 'git.push', sessionId: chat.id };
  expect(await callFails(chat.ws, push)).toBe('This repository has no remote to push to.');
  git('remote', 'add', 'origin', remote);
  git('checkout', '-q', '-b', 'feature');
  put(dir, 'a.txt', '1\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'one');
  expect(record(await call(chat.ws, push))).toMatchObject({ branch: 'feature', upstream: 'origin/feature' });
  expect(execFileSync('git', ['rev-parse', 'feature'], { cwd: remote, encoding: 'utf8' })).toBe(
    git('rev-parse', 'HEAD'),
  );

  // Someone else pushes to the branch first: pull.
  const other = join(daemon.root, fresh('push-other'));
  execFileSync('git', ['clone', '-q', '-b', 'feature', remote, other]);
  put(other, 'b.txt', 'theirs\n');
  const theirs = gitIn(other);
  theirs('add', '-A');
  theirs('-c', 'user.email=o@example.com', '-c', 'user.name=O', 'commit', '-q', '-m', 'theirs');
  theirs('push', '-q');
  put(dir, 'a.txt', '2\n');
  git('commit', '-q', '-am', 'two');
  expect(await callFails(chat.ws, push)).toMatch(/pull them first/);

  // A remote that turns the push down (a hook, a protected branch): its reason, not "pull".
  const strict = join(daemon.root, fresh('push-strict.git'));
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', strict]);
  put(strict, 'hooks/pre-receive', '#!/bin/sh\necho "feature is protected" >&2\nexit 1\n');
  chmodSync(join(strict, 'hooks/pre-receive'), 0o755);
  git('remote', 'set-url', 'origin', strict);
  expect(await callFails(chat.ws, push)).toBe(
    'The remote turned the push down (pre-receive hook declined): feature is protected',
  );

  // Not on a branch.
  git('checkout', '-q', '--detach');
  expect(await callFails(chat.ws, push)).toMatch(/Not on a branch/);
  chat.close();
});

test("a turn's snapshots leave the index, HEAD, branches and stash alone; unsafe checkpoint ids are refused", async ({
  daemon,
}) => {
  const folder = repo(daemon, fresh('git-untouched'));
  const dir = join(daemon.userHome, folder);
  const git = gitIn(dir);
  put(dir, '.gitignore', 'build/\n');
  put(dir, 'a.txt', '1\n2\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'files');
  // The user's own work before the turn: a stash, and an edit staged.
  put(dir, 'stashed.txt', 'later\n');
  git('stash', 'push', '-q', '-u', '-m', 'mine');
  put(dir, 'a.txt', '1\n2\nuser edit before the turn\n');
  git('add', 'a.txt');
  const state = (): string =>
    [
      git('status', '--porcelain=v2', '--branch'),
      git('rev-parse', 'HEAD'),
      git('stash', 'list'),
      git('log', '--oneline', '--exclude=refs/wandr/*', '--all'),
      git('ls-files', '--stage'),
      git('branch', '--list'),
    ].join('|');
  const before = state();

  const chat = await openIn(daemon, folder);
  expect(await chat.turn('edit file')).toBe('completed');
  await expect
    .poll(() => record(chat.of('turn')[0]?.['changes'] ?? {}))
    .toEqual({ files: 1, added: 5, removed: 0, checkpoint: expect.any(String) });
  const checkpoint = String(record(chat.of('turn')[0]?.['changes'])['checkpoint']);
  // Only what the turn did: the user's earlier edit is not in it.
  const turnDiff = await call(chat.ws, {
    t: 'git.diff',
    sessionId: chat.id,
    scope: { kind: 'turn', checkpoint },
  });
  expect([...byPath(turnDiff).keys()]).toEqual(['notes.md']);
  // Everything the user sees is as it was, but for the agent's file; the snapshots are refs of wandr's own.
  rmSync(join(dir, 'notes.md'));
  expect(state()).toBe(before);
  expect(git('for-each-ref', '--format=%(refname)', 'refs/wandr').trim().split('\n')).toEqual([
    `refs/wandr/checkpoints/${chat.id}/${checkpoint}/end`,
    `refs/wandr/checkpoints/${chat.id}/${checkpoint}/start`,
  ]);

  // A checkpoint id that is not a plain name never reaches git as an option or a revision.
  const leak = join(daemon.root, fresh('leak'));
  for (const bad of ['-x', `--output=${leak}`, 'a b', 'a:b', 'HEAD~1', '../x', '']) {
    // oxlint-disable-next-line no-await-in-loop -- one request after another on one socket
    const err = await callFails(chat.ws, {
      t: 'git.diff',
      sessionId: chat.id,
      scope: { kind: 'turn', checkpoint: bad },
    });
    expect(err, bad).not.toBe('');
  }
  expect(existsSync(leak)).toBe(false);
  chat.close();
});

test('a worktree from a folder reached through a symlink; from a folder git does not track, the top level', async ({
  daemon,
}) => {
  const folder = repo(daemon, fresh('git-wt-real'));
  const dir = join(daemon.userHome, folder);
  const git = gitIn(dir);
  put(dir, 'src/a.txt', '1\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'src');
  put(dir, 'scratch/x.txt', 'not committed\n');
  const link = fresh('git-wt-link');
  symlinkSync(dir, join(daemon.userHome, link));

  const inSrc = await Chat.open(daemon, 'claude', `${link}/src`, { worktree: { name: 'linked' } });
  const w = record(inSrc.info()['worktree']);
  expect(inSrc.info()['cwd']).toBe(join(String(w['path']), 'src'));
  expect(readFileSync(join(String(w['path']), 'src', 'a.txt'), 'utf8')).toBe('1\n');
  const inScratch = await Chat.open(daemon, 'claude', `${link}/scratch`, { worktree: { name: 'scratch' } });
  expect(inScratch.info()['cwd']).toBe(record(inScratch.info()['worktree'])['path']);

  // A repository without a commit has nothing to branch from.
  const empty = daemon.folder(fresh('git-wt-empty'));
  gitIn(join(daemon.userHome, empty))('init', '-q', '-b', 'main');
  const err = await Chat.open(daemon, 'claude', empty, { worktree: {} }).catch((e: unknown) => e);
  expect(String(err)).toContain('A worktree needs a repository with at least one commit.');
  inSrc.close();
  inScratch.close();
});
