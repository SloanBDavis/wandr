/**
 * The Changes sheet: what changed in a chat's repository, one turn's changes
 * (TurnItem.changes) or everything not committed yet, file by file, each
 * opening to its diff. Loaded when first opened (changes.tsx).
 */
import type { JSX } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import type {
  GitChangeKind,
  GitDiff,
  GitDiffFile,
  GitDiffScope,
  GitPr,
  GitPrInfo,
  GitStatus,
  PrWatch,
  TurnChanges,
} from '@wandr/protocol';
import { client } from '../../lib/client';
import { openBesideChat } from '../../lib/nav';
import { sessions } from '../../lib/state';
import { haptic } from '../../lib/util';
import { wide } from '../../ui/drawer';
import { GlassButton } from '../../ui/glass';
import { Icon, Spinner } from '../../ui/icons';
import { openMenu, openSheet, toast } from '../../ui/overlay';
import { Counts, plural } from './changes';
import { DiffView, PAGE_FILE } from './tools';

const BADGE: Record<GitChangeKind, { letter: string; label: string }> = {
  added: { letter: 'A', label: 'Added' },
  untracked: { letter: 'A', label: 'New' },
  modified: { letter: 'M', label: 'Modified' },
  deleted: { letter: 'D', label: 'Deleted' },
  renamed: { letter: 'R', label: 'Renamed' },
  copied: { letter: 'C', label: 'Copied' },
  typechange: { letter: 'T', label: 'Type changed' },
  conflicted: { letter: '!', label: 'Conflict' },
};

function FileRow({
  file,
  sessionId,
  scope,
  root,
}: {
  file: GitDiffFile;
  sessionId: string;
  scope: GitDiffScope;
  /** The repository's top level, which `file.path` is relative to (once known). */
  root?: string;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const [patch, setPatch] = useState(file.patch);
  const [loading, setLoading] = useState(false);
  const slash = file.path.lastIndexOf('/');
  const dir = slash < 0 ? '' : file.path.slice(0, slash + 1);
  const name = file.path.slice(slash + 1);
  const badge = BADGE[file.kind];
  const toggle = (): void => {
    haptic('light');
    const next = !open;
    setOpen(next);
    // Left out of the whole answer for room: this file alone fits.
    if (next && patch === undefined && file.omitted && !loading) {
      setLoading(true);
      void client
        .rpc({ t: 'git.diff', sessionId, scope, path: file.path })
        .then((d) => setPatch(d.files[0]?.patch))
        .catch(() => undefined)
        .finally(() => setLoading(false));
    }
  };
  return (
    <li class={`git-file ${open ? 'open' : ''}`} data-testid="git-file" data-path={file.path}>
      <button type="button" class="git-file-head" aria-expanded={open} onClick={toggle}>
        {/* The letter is for the eye; the button's name says the kind in words. */}
        <span class={`git-badge k-${file.kind}`} title={badge.label} aria-hidden="true">
          {badge.letter}
        </span>
        <span class="sr-only">{badge.label}: </span>
        <span class="git-path">
          {dir && <span class="git-dir">{dir}</span>}
          <span class="git-name">{name}</span>
          {file.from !== undefined && <span class="git-from">from {file.from}</span>}
        </span>
        {file.binary ? (
          <span class="git-counts">binary</span>
        ) : (
          <Counts added={file.added ?? 0} removed={file.removed ?? 0} />
        )}
        <Icon name={open ? 'up' : 'down'} size={13} stroke={2.5} class="git-chev" />
      </button>
      {open && (
        <div class="git-file-body">
          {root !== undefined && file.kind !== 'deleted' && PAGE_FILE.test(file.path) && (
            <button
              type="button"
              class="btn btn-secondary btn-sm git-preview"
              data-testid="git-file-preview"
              onClick={() =>
                void import('./page-sheet').then((m) => m.openPageFile(sessionId, `${root}/${file.path}`))
              }
            >
              Preview page
            </button>
          )}
          {patch !== undefined ? (
            <DiffView patch={patch} max={400} />
          ) : loading ? (
            <div class="git-note">
              <Spinner size={14} />
            </div>
          ) : (
            <div class="git-note">
              {file.binary
                ? 'A binary file: no lines to show.'
                : file.tooLarge
                  ? 'Too large to show here.'
                  : file.kind === 'deleted' || file.kind === 'renamed'
                    ? 'No changed lines.'
                    : 'No changes to show.'}
            </div>
          )}
        </div>
      )}
    </li>
  );
}

const errorText = (err: unknown, fallback: string): string => (err instanceof Error ? err.message : fallback);

/** The daemon's answer for a folder that is not in a repository (git/repo.ts). */
const NOT_A_REPO = /not in a git repository/i;

/**
 * "Write it for me": a small pencil in the corner of the text field it fills, a
 * spinner while the agent writes.
 */
function WriteButton({
  busy,
  disabled,
  testid,
  onClick,
}: {
  busy: boolean;
  disabled: boolean;
  testid: string;
  onClick: () => void;
}): JSX.Element {
  return (
    <button
      type="button"
      class="git-write"
      aria-label="Write it for me"
      title="Write it for me"
      aria-busy={busy}
      disabled={disabled}
      data-testid={testid}
      onClick={onClick}
    >
      {busy ? <Spinner size={14} /> : <Icon name="pencil" size={15} stroke={2.2} />}
    </button>
  );
}

/** Under what is not committed: a message (typed, or written by the agent) and Commit. */
function CommitBox({
  sessionId,
  files,
  done,
}: {
  sessionId: string;
  files: number;
  done: (status: GitStatus) => void;
}): JSX.Element {
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState<'draft' | 'commit' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const draft = async (): Promise<void> => {
    haptic('light');
    setBusy('draft');
    setError(null);
    try {
      setMessage((await client.rpc({ t: 'git.draft', sessionId, kind: 'commit' })).text);
    } catch (err) {
      setError(errorText(err, 'The agent could not write it'));
    } finally {
      setBusy(null);
    }
  };
  const commit = async (): Promise<void> => {
    haptic('medium');
    setBusy('commit');
    setError(null);
    try {
      const status = await client.rpc({ t: 'git.commit', sessionId, message });
      setMessage('');
      toast('Committed', 'check');
      done(status);
    } catch (err) {
      setError(errorText(err, 'Could not commit'));
    } finally {
      setBusy(null);
    }
  };
  return (
    <section class="git-box" data-testid="commit-box">
      <div class="git-field">
        <textarea
          class="git-input"
          rows={3}
          placeholder="Commit message"
          aria-label="Commit message"
          value={message}
          disabled={busy !== null}
          data-testid="commit-message"
          onInput={(e) => setMessage(e.currentTarget.value)}
        />
        <WriteButton
          busy={busy === 'draft'}
          disabled={busy !== null}
          testid="commit-draft"
          onClick={() => void draft()}
        />
      </div>
      {error && (
        <p class="git-error" role="alert" data-testid="commit-error">
          {error}
        </p>
      )}
      <button
        type="button"
        class="btn btn-primary btn-block"
        disabled={busy !== null || message.trim() === ''}
        data-testid="commit-submit"
        onClick={() => void commit()}
      >
        {busy === 'commit' ? <Spinner size={14} /> : null}
        Commit {plural(files, 'file')}
      </button>
    </section>
  );
}

const CHECKS: Record<GitPr['checks'], string> = {
  pending: 'Checks running',
  passing: 'Checks passed',
  failing: 'Checks failed',
  none: 'No checks',
};

function PrRow({ pr }: { pr: GitPr }): JSX.Element {
  const state =
    pr.state === 'open' ? (pr.draft ? 'Draft' : 'Open') : pr.state === 'merged' ? 'Merged' : 'Closed';
  const notes = [
    state,
    pr.state === 'open' ? CHECKS[pr.checks] : '',
    pr.review === 'approved' ? 'Approved' : pr.review === 'changes' ? 'Changes requested' : '',
    pr.conflicts === true ? 'Conflicts' : '',
  ].filter(Boolean);
  return (
    <a
      class={`git-pr checks-${pr.checks}`}
      href={pr.url}
      target="_blank"
      rel="noopener noreferrer"
      data-testid="git-pr"
      data-checks={pr.checks}
    >
      <span class="git-pr-num">#{pr.number}</span>
      <span class="git-pr-main">
        <span class="git-pr-title">{pr.title}</span>
        <span class="git-pr-sub">{notes.join(' · ')}</span>
      </span>
      <Icon name="share" size={15} stroke={2} />
    </a>
  );
}

const WATCH: Array<{ mode: PrWatch; label: string }> = [
  { mode: 'notify', label: 'Tell me' },
  { mode: 'agent', label: 'Tell the agent' },
  { mode: 'off', label: 'Off' },
];

/**
 * What happens when the pull request needs attention (SessionInfo.prWatch):
 * failed checks, a review asking for changes, new comments. A row of the PR's
 * card whose value opens a menu.
 */
function WatchRow({ sessionId }: { sessionId: string }): JSX.Element {
  const mode = sessions.value.find((x) => x.id === sessionId)?.prWatch ?? 'notify';
  const set = async (m: PrWatch): Promise<void> => {
    haptic('light');
    try {
      await client.rpc({ t: 'git.watch', sessionId, mode: m });
    } catch (err) {
      toast(errorText(err, 'Could not change that'), 'warn');
    }
  };
  return (
    <button
      type="button"
      class="git-watch"
      aria-haspopup="menu"
      data-testid="pr-watch"
      data-mode={mode}
      onClick={(e) =>
        openMenu(
          e.currentTarget,
          [
            {
              title: 'When checks fail, changes are requested or comments come in',
              items: WATCH.map((w) => ({
                label: w.label,
                checked: mode === w.mode,
                testid: `pr-watch-${w.mode}`,
                onSelect: () => void set(w.mode),
              })),
            },
          ],
          { testid: 'pr-watch-menu' },
        )
      }
    >
      <span class="git-watch-label">When it needs you</span>
      <span class="git-watch-value">{WATCH.find((w) => w.mode === mode)?.label}</span>
      <Icon name="down" size={13} stroke={2.4} class="git-chev" />
    </button>
  );
}

/** A title and a description (typed, or written by the agent), Draft, then Open. A sheet of its own. */
function PrForm({
  sessionId,
  created,
  close,
}: {
  sessionId: string;
  created: (pr: GitPr) => void;
  close: () => void;
}): JSX.Element {
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [asDraft, setAsDraft] = useState(false);
  const [busy, setBusy] = useState<'draft' | 'create' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const write = async (): Promise<void> => {
    haptic('light');
    setBusy('draft');
    setError(null);
    try {
      const { text } = await client.rpc({ t: 'git.draft', sessionId, kind: 'pr' });
      const [first = '', ...rest] = text.split('\n');
      setTitle(first.replace(/^#+\s*/, '').trim());
      setBody(rest.join('\n').trim());
    } catch (err) {
      setError(errorText(err, 'The agent could not write it'));
    } finally {
      setBusy(null);
    }
  };
  const create = async (): Promise<void> => {
    haptic('medium');
    setBusy('create');
    setError(null);
    try {
      const pr = await client.rpc({
        t: 'git.createPr',
        sessionId,
        title,
        body,
        ...(asDraft ? { draft: true } : {}),
      });
      toast(`Opened #${pr.number}`, 'check');
      created(pr);
      close();
    } catch (err) {
      setError(errorText(err, 'Could not open the pull request'));
    } finally {
      setBusy(null);
    }
  };
  return (
    <>
      <div class="sheet-head">
        <span class="glass-btn ghost" aria-hidden="true" />
        <h2>New pull request</h2>
        <GlassButton icon="close" label="Close" iconSize={18} onClick={close} testid="pr-close" />
      </div>
      <div class="sheet-scroll git-sheet" data-testid="pr-form">
        <input
          class="git-input"
          placeholder="Title"
          aria-label="Title"
          value={title}
          disabled={busy !== null}
          data-testid="pr-title"
          onInput={(e) => setTitle(e.currentTarget.value)}
        />
        <div class="git-field">
          <textarea
            class="git-input"
            rows={6}
            placeholder="What it changes, and why"
            aria-label="Description"
            value={body}
            disabled={busy !== null}
            data-testid="pr-body"
            onInput={(e) => setBody(e.currentTarget.value)}
          />
          <WriteButton
            busy={busy === 'draft'}
            disabled={busy !== null}
            testid="pr-draft"
            onClick={() => void write()}
          />
        </div>
        <div class="list git-list">
          <label class="cell">
            <span class="cell-icon">
              <Icon name="doc" size={17} stroke={2} />
            </span>
            <span class="cell-main cell-title">Draft</span>
            <input
              type="checkbox"
              class="switch"
              checked={asDraft}
              disabled={busy !== null}
              data-testid="pr-as-draft"
              onChange={(e) => setAsDraft(e.currentTarget.checked)}
            />
          </label>
        </div>
        {error && (
          <p class="git-error" role="alert" data-testid="pr-error">
            {error}
          </p>
        )}
        <button
          type="button"
          class="btn btn-primary btn-block"
          disabled={busy !== null || title.trim() === ''}
          data-testid="pr-submit"
          onClick={() => void create()}
        >
          {busy === 'create' ? <Spinner size={14} /> : null}
          Open pull request
        </button>
      </div>
    </>
  );
}

/**
 * The branch once nothing is left to commit: one primary button for the next
 * step (Push, else Create pull request). Its open pull request, when it has one,
 * shows whatever the step.
 */
function BranchActions({
  sessionId,
  status,
  committed,
  changed,
}: {
  sessionId: string;
  status: GitStatus;
  /** Nothing is left to commit: the next step is the branch's. */
  committed: boolean;
  changed: (status: GitStatus) => void;
}): JSX.Element | null {
  const [info, setInfo] = useState<GitPrInfo | null>(null);
  const [pushing, setPushing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const head = status.head;
  useEffect(() => {
    let live = true;
    client
      .rpc({ t: 'git.pr', sessionId })
      .then((i) => live && setInfo(i))
      .catch(() => live && setInfo({}));
    return () => {
      live = false;
    };
  }, [sessionId, head]);
  if (status.branch === undefined || head === undefined) return null;
  const ahead = status.ahead ?? 0;
  const canPush = status.upstream === undefined || ahead > 0;
  const push = async (): Promise<void> => {
    haptic('medium');
    setPushing(true);
    setError(null);
    try {
      changed(await client.rpc({ t: 'git.push', sessionId }));
      toast('Pushed', 'check');
    } catch (err) {
      setError(errorText(err, 'Could not push'));
    } finally {
      setPushing(false);
    }
  };
  const openForm = (): void => {
    haptic('light');
    openSheet(
      (close) => (
        <PrForm
          sessionId={sessionId}
          close={close}
          created={(p) => {
            setInfo({ pr: p });
            // Opening it pushed the branch.
            client
              .rpc({ t: 'git.status', sessionId })
              .then((s) => s && changed(s))
              .catch(() => undefined);
          }}
        />
      ),
      { testid: 'pr-sheet', label: 'New pull request' },
    );
  };
  const pr = info?.pr;
  const open = pr?.state === 'open';
  const next = !committed ? null : canPush ? 'push' : info !== null && !open ? 'pr' : null;
  return (
    <section class="git-actions" data-testid="branch-actions">
      {next === 'push' && (
        <button
          type="button"
          class="btn btn-primary btn-block"
          disabled={pushing}
          data-testid="git-push"
          onClick={() => void push()}
        >
          {pushing ? <Spinner size={14} /> : <Icon name="arrowUp" size={15} stroke={2.4} />}
          {status.upstream === undefined ? `Push ${status.branch}` : `Push ${plural(ahead, 'commit')}`}
        </button>
      )}
      {error && (
        <p class="git-error" role="alert" data-testid="push-error">
          {error}
        </p>
      )}
      {next === 'pr' &&
        (info?.unavailable !== undefined ? (
          <p class="git-note" data-testid="pr-unavailable">
            {info.unavailable}
          </p>
        ) : (
          <button
            type="button"
            class="btn btn-primary btn-block"
            data-testid="pr-open-form"
            onClick={openForm}
          >
            <Icon name="branch" size={15} stroke={2.4} />
            Create pull request
          </button>
        ))}
      {pr !== undefined && open ? (
        <div class="git-pr-card">
          <PrRow pr={pr} />
          <WatchRow sessionId={sessionId} />
        </div>
      ) : (
        pr !== undefined && (
          <div class="git-pr-card">
            <PrRow pr={pr} />
          </div>
        )
      )}
    </section>
  );
}

type View = 'turn' | 'worktree';

/** The changes and what to do with them: in a sheet, or in a tile of their own (screens/tool-pane.tsx). */
export function Changes({
  sessionId,
  turn,
  initial,
  close,
  onTile,
}: {
  sessionId: string;
  turn?: TurnChanges;
  initial: View;
  close: () => void;
  /** In a sheet on a wide screen: moves them to a tile beside the chat. */
  onTile?: () => void;
}): JSX.Element {
  const [view, setView] = useState<View>(initial);
  const [diff, setDiff] = useState<GitDiff | null>(null);
  const [status, setStatus] = useState<GitStatus | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  /** Bumped after a commit: what is not committed changed. */
  const [rev, setRev] = useState(0);
  const checkpoint = view === 'turn' ? turn?.checkpoint : undefined;
  const scope: GitDiffScope = checkpoint === undefined ? { kind: 'worktree' } : { kind: 'turn', checkpoint };

  useEffect(() => {
    let live = true;
    setDiff(null);
    setError(null);
    client
      .rpc({
        t: 'git.diff',
        sessionId,
        scope: checkpoint === undefined ? { kind: 'worktree' } : { kind: 'turn', checkpoint },
      })
      .then((d) => live && setDiff(d))
      .catch(
        (err: unknown) => live && setError(err instanceof Error ? err.message : 'Could not read the changes'),
      );
    return () => {
      live = false;
    };
  }, [sessionId, checkpoint, rev]);

  useEffect(() => {
    client
      .rpc({ t: 'git.status', sessionId })
      .then(setStatus)
      .catch(() => setStatus(null));
  }, [sessionId]);

  const files = diff?.files ?? [];
  const notRepo = error !== null && NOT_A_REPO.test(error);
  return (
    <>
      <div class="sheet-head">
        {onTile ? (
          <GlassButton
            icon="split"
            label="Open beside the chat"
            iconSize={18}
            onClick={onTile}
            testid="changes-to-tile"
          />
        ) : (
          <span class="glass-btn ghost" aria-hidden="true" />
        )}
        <h2>Changes</h2>
        <GlassButton icon="close" label="Close" iconSize={18} onClick={close} testid="changes-close" />
      </div>
      <div class="sheet-scroll git-sheet" data-testid="changes-view" data-view={view}>
        {turn && (
          <fieldset class="segmented git-seg" aria-label="Which changes">
            <button
              type="button"
              aria-pressed={view === 'turn'}
              data-testid="changes-turn"
              onClick={() => setView('turn')}
            >
              This turn
            </button>
            <button
              type="button"
              aria-pressed={view === 'worktree'}
              data-testid="changes-worktree"
              onClick={() => setView('worktree')}
            >
              Not committed
            </button>
          </fieldset>
        )}
        {/* One quiet line: the branch, then how much changed ("vite-6 · 3 files +4 −8"). */}
        {(status || (diff && files.length > 0)) && (
          <div class="git-meta">
            {status && (
              <span class="git-branch" data-testid="git-branch">
                <Icon name="branch" size={13} stroke={2.2} />
                <span class="git-branch-name">{status.branch ?? `detached at ${status.head ?? '?'}`}</span>
              </span>
            )}
            {status && (status.behind ?? 0) > 0 && <span>· {status.behind} behind</span>}
            {diff && files.length > 0 && (
              <span class="git-summary" data-testid="changes-summary">
                {status && '· '}
                {plural(files.length, 'file')} <Counts added={diff.added} removed={diff.removed} />
              </span>
            )}
          </div>
        )}
        {notRepo ? (
          <p class="git-empty" data-testid="changes-no-repo">
            This folder isn't a git repository.
          </p>
        ) : error ? (
          <p class="git-empty error" role="alert">
            {error}
          </p>
        ) : diff === null ? (
          <div class="git-empty">
            <Spinner size={18} />
          </div>
        ) : files.length === 0 ? (
          <p class="git-empty" data-testid="changes-empty">
            {view === 'turn' ? 'This turn changed no files.' : 'Nothing to commit.'}
          </p>
        ) : (
          <>
            <ul class="git-files">
              {files.map((f) => (
                <FileRow
                  key={`${view}:${f.path}`}
                  file={f}
                  sessionId={sessionId}
                  scope={scope}
                  root={status?.root}
                />
              ))}
            </ul>
            {diff.truncated && <p class="git-note">Too many changes to show every line.</p>}
            {view === 'worktree' && (
              <CommitBox
                sessionId={sessionId}
                files={files.length}
                done={(s) => {
                  setStatus(s);
                  setRev((r) => r + 1);
                }}
              />
            )}
          </>
        )}
        {view === 'worktree' && status && diff !== null && (
          <BranchActions
            sessionId={sessionId}
            status={status}
            committed={files.length === 0}
            changed={setStatus}
          />
        )}
      </div>
    </>
  );
}

/** The Changes sheet: one turn's (with the uncommitted ones a tap away), or the uncommitted ones. */
export function openChangesSheet(sessionId: string, turn?: TurnChanges): void {
  openSheet(
    (close) => (
      <Changes
        sessionId={sessionId}
        turn={turn}
        initial={turn ? 'turn' : 'worktree'}
        close={close}
        onTile={
          wide.peek()
            ? () => {
                close();
                openBesideChat({ name: 'changes', id: sessionId });
              }
            : undefined
        }
      />
    ),
    {
      testid: 'changes-sheet',
      label: 'Changes',
      large: true,
    },
  );
}
