/**
 * What each turn of a chat changed, from snapshots of the working tree taken
 * when the turn starts and when it ends.
 *
 * A snapshot is a commit made from a temporary copy of the index (so the
 * user's own index, branch and stash never change), with every file that is
 * not ignored added to it. It is kept alive by a ref under
 * refs/wandr/checkpoints/<chat>/<turn>/{start,end}, so gc never prunes it;
 * `git for-each-ref refs/wandr` lists them, and deleting the chat removes them.
 *
 * One look over the working tree (`git status`) finds what differs from the
 * index; only those files are read into the copy. Untracked files over
 * MAX_UNTRACKED_BYTES are left out: every snapshot would otherwise copy them into
 * the user's object store again, kept there by the refs for KEEP_TURNS turns.
 *
 * The message that starts a turn waits for the start snapshot only a moment
 * (see ChatSession): in a big repository the agent gets it while the snapshot is
 * still being taken. Such a snapshot may have read a file the agent changed
 * since, and would then hide that change: once it is taken, the files it read
 * (and their folders) are looked at, and if any changed after the message went
 * out, that turn shows no changes. So does a snapshot that takes longer than its
 * budget. Wrong changes are never shown; missing ones sometimes are.
 *
 * A message the agent takes in the middle of a turn becomes the next turn: it
 * follows the one that runs, and starts from that one's end snapshot. So does a
 * turn that starts while the last one's end snapshot is still being taken: it
 * does not wait for it.
 */
import { copyFile, lstat, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { GitDiff, TurnChanges } from '@wandr/protocol';
import { log } from '../log.ts';
import { Serial } from '../util/serial.ts';
import { diffRevs } from './diff.ts';
import { findRepo, type Repo } from './repo.ts';
import { git, GitError, gitText, splitZ } from './run.ts';
import { parseNumstat } from './status.ts';

const PREFIX = 'refs/wandr/checkpoints';
/** How long the snapshot at the start of a turn may take, all steps together. */
const START_BUDGET_MS = 2000;
const END_BUDGET_MS = 15_000;
/** A turn that starts this soon after the last one ended starts from its end snapshot. */
const REUSE_END_MS = 2000;
/** Turns whose snapshots a chat keeps. */
const KEEP_TURNS = 100;
/** Untracked files bigger than this stay out of snapshots (a dataset, a build left lying around). */
const MAX_UNTRACKED_BYTES = 20 * 1024 * 1024;
/**
 * What listing the changed and untracked files may print. More means a repository
 * with no .gitignore for its dependencies: the snapshot is given up, not made of them all.
 */
const MAX_STATUS_LIST = 2 * 1024 * 1024;
/**
 * A file changed this long before the message went out may still be the agent's:
 * some file systems keep times to the second.
 */
const CLOCK_SLACK_MS = 1000;

/** Who made a snapshot: not the user (who may have no identity configured). */
const IDENTITY = {
  GIT_AUTHOR_NAME: 'wandr',
  GIT_AUTHOR_EMAIL: 'wandr@localhost',
  GIT_COMMITTER_NAME: 'wandr',
  GIT_COMMITTER_EMAIL: 'wandr@localhost',
};

const SAFE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * What differs from the index in the working tree, in one look: changed and deleted
 * tracked files, and untracked ones (not ignored), relative to the top level.
 */
async function changedPaths(
  repo: Repo,
  env: Record<string, string>,
  timeoutMs: number,
): Promise<{ tracked: string[]; untracked: string[] }> {
  let out: string;
  try {
    out = await gitText(
      repo.root,
      [
        'status',
        '--porcelain=v2',
        '-z',
        '--untracked-files=all',
        '--no-renames',
        // A submodule counts when its commit changed (what a snapshot records), not its files.
        '--ignore-submodules=dirty',
      ],
      { env, timeoutMs, maxBytes: MAX_STATUS_LIST },
    );
  } catch (err) {
    if (err instanceof GitError && err.message.endsWith('output too large'))
      throw new GitError('too many changed files to snapshot', null, '');
    throw err;
  }
  const tracked: string[] = [];
  const untracked: string[] = [];
  const records = splitZ(out);
  for (let i = 0; i < records.length; i++) {
    const r = records[i] ?? '';
    const f = r.split(' ');
    // 1 XY sub mH mI mW hH hI path; 2 XY … Xscore path NUL origPath; u XY sub m1 m2 m3 mW h1 h2 h3 path
    if (r.startsWith('1 ') || r.startsWith('2 ')) {
      const two = r.startsWith('2 ');
      if (two) i += 1;
      // Y: the working tree against the index. What is only staged is in the copy already.
      if (f[1]?.[1] !== '.') tracked.push(f.slice(two ? 9 : 8).join(' '));
    } else if (r.startsWith('u ')) tracked.push(f.slice(10).join(' '));
    // An untracked repository inside this one is listed as its folder.
    else if (r.startsWith('? ')) untracked.push(r.slice(2).replace(/\/$/, ''));
  }
  return { tracked, untracked };
}

/** Untracked files small enough to snapshot (see MAX_UNTRACKED_BYTES). */
async function smallEnough(repo: Repo, paths: string[]): Promise<string[]> {
  const sizes = await Promise.all(
    paths.map((p) =>
      lstat(join(repo.root, p)).then(
        (st) => (st.isFile() ? st.size : 0),
        () => 0,
      ),
    ),
  );
  return paths.filter((_, i) => (sizes[i] ?? 0) <= MAX_UNTRACKED_BYTES);
}

/** A snapshot: its commit, and the files read into it (the others are as in the index). */
interface Snapshot {
  commit: string;
  read: string[];
}

/** A commit of the working tree as it is now (ignored files and big untracked ones left out). */
async function snapshot(repo: Repo, budgetMs: number): Promise<Snapshot> {
  const deadline = Date.now() + budgetMs;
  // What the next step may take: the budget is for the whole snapshot, not for each step.
  const left = (): number => {
    const ms = deadline - Date.now();
    if (ms <= 0) throw new GitError('the snapshot took too long', null, '');
    return ms;
  };
  const dir = await mkdtemp(join(tmpdir(), 'wandr-snap-'));
  try {
    const index = join(dir, 'index');
    // A copy of the real index: its stat data spares reading files that did not change.
    await copyFile(join(repo.gitDir, 'index'), index).catch(() => undefined);
    const env = { GIT_INDEX_FILE: index, ...IDENTITY };
    const { tracked, untracked } = await changedPaths(repo, env, left());
    const read = [...tracked, ...(await smallEnough(repo, untracked))];
    if (read.length > 0) {
      // The paths on stdin: there may be more than a command line holds.
      try {
        await git(repo.root, ['update-index', '--add', '--remove', '-z', '--stdin'], {
          env,
          timeoutMs: left(),
          stdin: `${read.join('\0')}\0`,
        });
      } catch (err) {
        // A file it cannot read (another user's): add what can be read, as `git add` does.
        if (!(err instanceof GitError) || err.code === null) throw err;
        const spec = read.map((p) => `:(literal)${p}`);
        await git(
          repo.root,
          ['add', '--all', '--ignore-errors', '--pathspec-from-file=-', '--pathspec-file-nul'],
          { env, timeoutMs: left(), stdin: `${spec.join('\0')}\0`, okCodes: [1] },
        );
      }
    }
    const tree = (await gitText(repo.root, ['write-tree'], { env, timeoutMs: left() })).trim();
    const parent = repo.hasHead ? ['-p', 'HEAD'] : [];
    const commit = await gitText(
      repo.root,
      ['commit-tree', '--no-gpg-sign', tree, ...parent, '-m', 'wandr checkpoint'],
      { env, timeoutMs: left() },
    );
    return { commit: commit.trim(), read };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Whether any of `paths`, or a folder they are in, changed at `since` or later. By
 * the status change time too: a file moved or copied with its old modification time
 * gets a new one. A file that is gone is told by its folder; a folder that is gone
 * counts as changed.
 */
async function changedSince(repo: Repo, paths: readonly string[], since: number): Promise<boolean> {
  const files = new Set(paths);
  const look = new Set<string>();
  for (const p of paths) {
    look.add(p);
    look.add(dirname(p));
  }
  const times = await Promise.all(
    [...look].map((p) =>
      lstat(join(repo.root, p)).then(
        (st) => Math.max(st.ctimeMs, st.mtimeMs),
        () => (files.has(p) ? 0 : Number.POSITIVE_INFINITY),
      ),
    ),
  );
  return times.some((t) => t >= since - CLOCK_SLACK_MS);
}

const refOf = (chat: string, turn: string, end: 'start' | 'end'): string =>
  `${PREFIX}/${chat}/${turn}/${end}`;

/** The snapshots of one chat. */
export class Checkpoints {
  private repo: Repo | undefined;
  private looked = 0;
  /** The snapshot taken at the start of the turn that runs, and the turn it belongs to. */
  private started: { turn: string; commit: string } | undefined;
  /** The last turn's end: the next turn, sent right after it, starts from it. */
  private lastEnd: { commit: string; at: number } | undefined;
  /** Messages the agent took in the middle of a turn, oldest first: each is the turn after. */
  private followers: string[] = [];
  /** One snapshot at a time, in order: a turn's start is never taken before the end it follows. */
  private readonly queue = new Serial();
  /** End snapshots asked for and not taken yet. */
  private ending = 0;
  /** The start snapshot asked for last, and when its message went out, if before it was taken. */
  private taking: { turn: string; sentAt?: number } | undefined;

  private serial<T>(op: () => Promise<T>): Promise<T> {
    return this.queue.run(op);
  }

  constructor(
    private readonly cwd: string,
    private readonly chatId: string,
  ) {}

  /** The repository, looked up again at most once a minute while there is none (a `git init` later). */
  private async repository(): Promise<Repo | undefined> {
    if (this.repo !== undefined) return this.repo;
    if (Date.now() - this.looked < 60_000) return undefined;
    this.looked = Date.now();
    this.repo = await findRepo(this.cwd).catch(() => undefined);
    return this.repo;
  }

  /**
   * Before turn `turn` starts (a user message id). Never fails; may take up to its
   * budget. Its message may go out before it is done: say so with `sending`.
   */
  start(turn: string): Promise<void> {
    if (this.ending > 0) {
      // The last turn's end is being taken (which may take a while): this turn starts
      // where that one ends, and its message goes out now.
      void this.serial(() => {
        const last = this.lastEnd;
        this.lastEnd = undefined;
        this.followers = [];
        this.started = last === undefined || !SAFE.test(turn) ? undefined : { turn, commit: last.commit };
        return Promise.resolve();
      });
      return Promise.resolve();
    }
    const mark: { turn: string; sentAt?: number } = { turn };
    this.taking = mark;
    return this.serial(async () => {
      this.started = undefined;
      // A turn that starts afresh: whatever was taken in the middle of the last one is past.
      this.followers = [];
      if (!SAFE.test(this.chatId) || !SAFE.test(turn)) return;
      const last = this.lastEnd;
      this.lastEnd = undefined;
      if (last !== undefined && Date.now() - last.at < REUSE_END_MS) {
        this.started = { turn, commit: last.commit };
        return;
      }
      try {
        let repo = await this.repository();
        if (repo === undefined) return;
        // A repository may get its first commit during the chat.
        if (!repo.hasHead) repo = this.repo = (await findRepo(this.cwd)) ?? repo;
        const snap = await snapshot(repo, START_BUDGET_MS);
        // Taken while the agent had the message already: what it read must be as it was before.
        if (mark.sentAt !== undefined && (await changedSince(repo, snap.read, mark.sentAt))) {
          log.debug(`a file changed while the start of a turn was taken in ${this.chatId}: no checkpoint`);
          return;
        }
        this.started = { turn, commit: snap.commit };
      } catch (err) {
        log.debug(`no checkpoint at the start of a turn in ${this.chatId}`, err);
      } finally {
        if (this.taking === mark) this.taking = undefined;
      }
    });
  }

  /** The message of turn `turn` goes to the agent now, maybe before `start` is done. */
  sending(turn: string): void {
    if (this.taking?.turn === turn) this.taking.sentAt ??= Date.now();
  }

  /** Turn `turn` (a user message id) was taken in the middle of the turn that runs: it comes after it. */
  follow(turn: string): Promise<void> {
    return this.serial(() => {
      if (!SAFE.test(turn)) return Promise.resolve();
      const last = this.lastEnd;
      // The turn it was sent in ended already: it starts from that end.
      if (this.started === undefined && last !== undefined && Date.now() - last.at < REUSE_END_MS) {
        this.lastEnd = undefined;
        this.started = { turn, commit: last.commit };
      } else {
        this.followers.push(turn);
      }
      return Promise.resolve();
    });
  }

  /** It was not sent after all (the agent failed to take it). */
  unfollow(turn: string): Promise<void> {
    return this.serial(() => {
      this.followers = this.followers.filter((t) => t !== turn);
      return Promise.resolve();
    });
  }

  /** `start` was taken for a message that did not go out after all (taken back, stopped). */
  cancel(turn: string): Promise<void> {
    return this.serial(() => {
      if (this.started?.turn === turn) this.started = undefined;
      return Promise.resolve();
    });
  }

  /** After the turn that `start` began: what it changed, or undefined (nothing, or no snapshot). */
  async end(): Promise<TurnChanges | undefined> {
    this.ending += 1;
    try {
      return await this.serial(() => this.finish());
    } finally {
      this.ending -= 1;
    }
  }

  private async finish(): Promise<TurnChanges | undefined> {
    const started = this.started;
    this.started = undefined;
    // Only this end may be what the next turn starts from.
    this.lastEnd = undefined;
    const follower = this.followers.shift();
    const repo = this.repo;
    // Taken even when this turn has no start: the next turn may start from it.
    if (repo === undefined) return undefined;
    try {
      const { commit } = await snapshot(repo, END_BUDGET_MS);
      this.lastEnd = { commit, at: Date.now() };
      // The next turn was sent during this one: it starts where this one ends.
      if (follower !== undefined) this.started = { turn: follower, commit };
      if (started === undefined) return undefined;
      const { turn } = started;
      await git(repo.root, ['update-ref', '--stdin'], {
        stdin:
          `update ${refOf(this.chatId, turn, 'start')} ${started.commit}\n` +
          `update ${refOf(this.chatId, turn, 'end')} ${commit}\n`,
      });
      const stat = parseNumstat(
        await gitText(repo.root, ['diff', '--numstat', '-z', '--find-renames', started.commit, commit, '--']),
      );
      let added = 0;
      let removed = 0;
      for (const n of stat.values()) {
        added += n.added ?? 0;
        removed += n.removed ?? 0;
      }
      void this.prune(repo);
      return stat.size === 0 ? undefined : { files: stat.size, added, removed, checkpoint: turn };
    } catch (err) {
      log.debug(`no checkpoint at the end of a turn in ${this.chatId}`, err);
      return undefined;
    }
  }

  /** What turn `turn` changed, file by file. */
  async diff(turn: string, path?: string): Promise<GitDiff> {
    if (!SAFE.test(turn)) throw new Error('no such turn');
    const repo = this.repo ?? (await findRepo(this.cwd));
    if (repo === undefined) throw new Error('not in a git repository');
    return diffRevs(repo, refOf(this.chatId, turn, 'start'), refOf(this.chatId, turn, 'end'), path);
  }

  /** Only the newest KEEP_TURNS turns keep their snapshots. */
  private async prune(repo: Repo): Promise<void> {
    try {
      const out = await gitText(repo.root, [
        'for-each-ref',
        '--sort=-creatordate',
        '--format=%(refname)',
        `${PREFIX}/${this.chatId}/`,
      ]);
      const turns = new Map<string, string[]>();
      for (const ref of out.split('\n').filter(Boolean)) {
        const turn = ref.split('/').at(-2) ?? '';
        turns.set(turn, [...(turns.get(turn) ?? []), ref]);
      }
      const old = [...turns.values()].slice(KEEP_TURNS).flat();
      if (old.length > 0) await deleteRefs(repo, old);
    } catch (err) {
      log.debug(`pruning checkpoints of ${this.chatId} failed`, err);
    }
  }

  /** The chat is deleted: so are its snapshots. */
  drop(): Promise<void> {
    return this.serial(() => this.dropNow());
  }

  private async dropNow(): Promise<void> {
    if (!SAFE.test(this.chatId)) return;
    const repo = this.repo ?? (await findRepo(this.cwd).catch(() => undefined));
    if (repo === undefined) return;
    try {
      const out = await gitText(repo.root, [
        'for-each-ref',
        '--format=%(refname)',
        `${PREFIX}/${this.chatId}/`,
      ]);
      const refs = out.split('\n').filter(Boolean);
      if (refs.length > 0) await deleteRefs(repo, refs);
    } catch (err) {
      log.debug(`removing checkpoints of ${this.chatId} failed`, err);
    }
  }
}

async function deleteRefs(repo: Repo, refs: string[]): Promise<void> {
  await git(repo.root, ['update-ref', '--stdin'], { stdin: refs.map((r) => `delete ${r}\n`).join('') });
}
