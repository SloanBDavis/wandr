import { h, type JSX } from 'preact';
import { useMemo, useState } from 'preact/hooks';
import type { Signal } from '@preact/signals';
import type { ChatItem, PreviewServer, ToolDetail, ToolItem } from '@wandr/protocol';
import { ansiToHtml } from '../../lib/ansi';
import { rendererOf, toolView } from '../../lib/mods';
import { ModBoundary } from '../../ui/mod-ui';
import { childrenOf, type ChatState } from '../../lib/state';
import { picsOf } from '../../lib/images';
import { Thumbs } from '../../ui/thumbs';
import { GlassButton, GlassSurface } from '../../ui/glass';
import { Icon, Spinner, type IconName } from '../../ui/icons';
import { client } from '../../lib/client';
import { openSheet, toast } from '../../ui/overlay';
import { openDocument } from './documents';
import { Markdown } from './md';
import { PreviewChips, PreviewStrip } from '../preview/strip';

// ------------------------------------------------------------ naming

function toolIcon(name: string): IconName {
  switch (name) {
    case 'Bash':
      return 'terminal';
    case 'Read':
    case 'Document':
      return 'doc';
    case 'Write':
      return 'addSquare';
    case 'Edit':
      return 'pencil';
    case 'Glob':
    case 'Grep':
      return 'search';
    case 'WebFetch':
    case 'WebSearch':
      return 'globe';
    case 'Todo':
      return 'list';
    default:
      return 'code';
  }
}

function verb(t: ToolItem): string {
  const running = t.status === 'running';
  switch (t.name) {
    case 'Bash':
      return running ? 'Running' : 'Ran';
    case 'Read':
      return running ? 'Reading' : 'Read';
    case 'Write':
    case 'Document':
      return running ? 'Writing' : 'Wrote';
    case 'Edit':
      return running ? 'Editing' : 'Edited';
    case 'Glob':
      return running ? 'Finding' : 'Found';
    case 'Grep':
      return running ? 'Searching' : 'Searched';
    case 'WebFetch':
      return running ? 'Fetching' : 'Fetched';
    case 'WebSearch':
      return running ? 'Searching the web' : 'Searched the web';
    case 'Todo':
      return 'Updated plan';
    case 'Task':
      return 'Agent';
    default:
      return t.name.replace(/^mcp__/, '').replace(/__/g, ' · ');
  }
}

const plural = (c: number, one: string, many: string): string => `${c} ${c === 1 ? one : many}`;

/** "Ran 3 commands, edited 2 files" */
export function summarize(tools: ToolItem[]): string {
  const n: Record<string, number> = {};
  for (const t of tools) {
    const k =
      t.name === 'Bash'
        ? 'cmd'
        : t.name === 'Edit' || t.name === 'Write'
          ? 'edit'
          : t.name === 'Read'
            ? 'read'
            : t.name === 'Grep' || t.name === 'Glob' || t.name === 'WebSearch'
              ? 'search'
              : t.name === 'WebFetch'
                ? 'fetch'
                : 'other';
    n[k] = (n[k] ?? 0) + 1;
  }
  const parts: string[] = [];
  if (n.cmd) parts.push(`ran ${plural(n.cmd, 'command', 'commands')}`);
  if (n.edit) parts.push(`edited ${plural(n.edit, 'file', 'files')}`);
  if (n.read) parts.push(`read ${plural(n.read, 'file', 'files')}`);
  if (n.search) parts.push(plural(n.search, 'search', 'searches'));
  if (n.fetch) parts.push(`fetched ${plural(n.fetch, 'page', 'pages')}`);
  if (n.other) parts.push(plural(n.other, 'other step', 'other steps'));
  const s = parts.join(', ');
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// ------------------------------------------------------------ details

export function Output({
  text,
  truncated,
  ansi = true,
}: {
  text: string;
  truncated?: boolean;
  ansi?: boolean;
}): JSX.Element {
  const [all, setAll] = useState(false);
  const lines = text.split('\n');
  const long = lines.length > 24;
  const shown = long && !all ? lines.slice(0, 24).join('\n') : text;
  const html = useMemo(() => (ansi ? ansiToHtml(shown) : null), [shown, ansi]);
  return (
    <div class="tool-output">
      {html !== null ? <pre dangerouslySetInnerHTML={{ __html: html }} /> : <pre>{shown}</pre>}
      {long && !all && (
        <button type="button" class="tool-more" onClick={() => setAll(true)}>
          Show {lines.length - 24} more lines
        </button>
      )}
      {truncated && (all || !long) && <div class="tool-note">Output truncated by the host</div>}
    </div>
  );
}

interface DiffLine {
  /** Position in the patch; diff lines are positional by nature. */
  key: string;
  kind: 'add' | 'del' | 'ctx' | 'hunk';
  text: string;
  a?: number;
  b?: number;
}

function parsePatch(patch: string): DiffLine[] {
  const out: DiffLine[] = [];
  let a = 0;
  let b = 0;
  // The file's header ends at the first hunk: after it a line that starts with --- or +++
  // is a removed or added line (an SQL or Lua comment), not the names of the files.
  let header = true;
  // The patch ends with a line end: nothing follows it, not one more (empty) line of the file.
  for (const raw of patch.replace(/\n$/, '').split('\n')) {
    if (raw.startsWith('diff ') || raw.startsWith('index ')) continue;
    if (header && (raw.startsWith('---') || raw.startsWith('+++'))) continue;
    const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(raw);
    if (m) {
      header = false;
      a = Number(m[1]);
      b = Number(m[2]);
      out.push({ key: `h${out.length}`, kind: 'hunk', text: (m[3] ?? '').trim() });
      continue;
    }
    const sign = raw[0];
    const text = raw.slice(1);
    const key = `l${out.length}`;
    if (sign === '+') out.push({ key, kind: 'add', text, b: b++ });
    else if (sign === '-') out.push({ key, kind: 'del', text, a: a++ });
    else if (sign === '\\') continue;
    else out.push({ key, kind: 'ctx', text, a: a++, b: b++ });
  }
  return out;
}

export function DiffView({ patch, max = 60 }: { patch: string; max?: number }): JSX.Element {
  const lines = useMemo(() => parsePatch(patch), [patch]);
  const [all, setAll] = useState(false);
  const shown = all ? lines : lines.slice(0, max);
  return (
    <div class="diff" data-testid="diff-view">
      <div class="diff-scroll">
        <table>
          <tbody>
            {shown.map((l) =>
              l.kind === 'hunk' ? (
                <tr key={l.key} class="d-hunk">
                  <td class="d-n" colSpan={2} aria-hidden="true">
                    {' '}
                  </td>
                  <td class="d-t">{l.text || '⋯'}</td>
                </tr>
              ) : (
                <tr key={l.key} class={`d-${l.kind}`}>
                  <td class="d-n">{l.kind === 'add' ? '' : l.a}</td>
                  <td class="d-n">{l.kind === 'del' ? '' : l.b}</td>
                  <td class="d-t">
                    <span class="d-s">{l.kind === 'add' ? '+' : l.kind === 'del' ? '−' : ' '}</span>
                    {l.text}
                  </td>
                </tr>
              ),
            )}
          </tbody>
        </table>
      </div>
      {lines.length > max && !all && (
        <button type="button" class="tool-more" onClick={() => setAll(true)}>
          Show {lines.length - max} more lines
        </button>
      )}
    </div>
  );
}

export function CommandBox({ command, cwd }: { command: string; cwd?: string }): JSX.Element {
  return (
    <div class="cmd-box">
      {cwd && <div class="cmd-cwd">{cwd}</div>}
      <code>
        <span class="cmd-prompt">$</span>
        {command}
      </code>
    </div>
  );
}

export function DetailView({ detail }: { detail: ToolDetail }): JSX.Element {
  switch (detail.type) {
    case 'command':
      return <CommandBox command={detail.command} cwd={detail.cwd} />;
    case 'diff':
      return <DiffView patch={detail.patch} />;
    case 'file':
      return detail.content ? (
        <div class="tool-output">
          <pre>{detail.content}</pre>
        </div>
      ) : (
        <div class="tool-kv">
          <span>File</span>
          <code>{detail.path}</code>
        </div>
      );
    case 'todos':
      return <TodoList todos={detail.todos} />;
    case 'search':
      return (
        <div class="tool-kv">
          <span>Query</span>
          <code>{detail.query}</code>
          {detail.path && (
            <>
              <span>In</span>
              <code>{detail.path}</code>
            </>
          )}
        </div>
      );
    case 'document':
      return detail.text === undefined ? (
        <div class="tool-kv">
          <span>File</span>
          <code>{detail.path}</code>
        </div>
      ) : (
        <button type="button" class="btn btn-secondary btn-sm" onClick={() => openDocument(detail)}>
          Open {detail.title}
        </button>
      );
    case 'url':
      return (
        <div class="tool-kv">
          <span>URL</span>
          <a href={detail.url} target="_blank" rel="noopener noreferrer">
            {detail.url}
          </a>
        </div>
      );
    default: {
      const never: never = detail;
      return never;
    }
  }
}

function TodoList({
  todos,
}: {
  todos: Array<{ text: string; status: 'pending' | 'in_progress' | 'completed' }>;
}): JSX.Element {
  return (
    <ul class="todos" data-testid="todo-list">
      {todos.map((t) => (
        <li key={t.text} class={`todo-${t.status}`}>
          <span class="todo-box" aria-hidden="true">
            {t.status === 'completed' && <Icon name="check" size={13} stroke={3} />}
            {t.status === 'in_progress' && <span class="todo-dot" />}
          </span>
          <span class="todo-text">{t.text}</span>
          <span class="sr-only">{t.status.replace('_', ' ')}</span>
        </li>
      ))}
    </ul>
  );
}

function Json({ value }: { value: unknown }): JSX.Element {
  const text = useMemo(() => {
    try {
      return JSON.stringify(value, null, 2);
    } catch {
      return String(value);
    }
  }, [value]);
  return (
    <div class="tool-output">
      <pre>{text}</pre>
    </div>
  );
}

// ------------------------------------------------------------ rows

function StatusMark({ t }: { t: ToolItem }): JSX.Element | null {
  if (t.status === 'running') return <Spinner size={15} />;
  if (t.status === 'error')
    return (
      <span class="tool-status bad" aria-label="Failed">
        <Icon name="close" size={13} stroke={2.6} />
      </span>
    );
  if (t.status === 'denied')
    return (
      <span class="tool-status bad" aria-label="Denied">
        Denied
      </span>
    );
  return null;
}

function Meta({ t }: { t: ToolItem }): JSX.Element | null {
  const d = t.detail;
  if (d?.type === 'diff')
    return (
      <span class="diff-counts">
        <span class="plus">+{d.added}</span>
        <span class="minus">−{d.removed}</span>
      </span>
    );
  if (d?.type === 'command' && d.exitCode !== undefined && d.exitCode !== 0)
    return <span class="exit-chip">exit {d.exitCode}</span>;
  return null;
}

/** What an item says the agent is doing right now, for the folded work line. */
export function activityOf(item: ChatItem): string {
  if (item.kind === 'thinking') return item.streaming ? 'Thinking' : '';
  if (item.kind === 'text') return item.streaming ? 'Writing' : '';
  if (item.kind !== 'tool' || item.status !== 'running') return '';
  if (item.name === 'Task') return `Agent: ${item.title}`;
  if (item.name === 'Todo') return 'Planning';
  return `${verb(item)} ${item.title}`;
}

/** The page a finished step wrote or changed (an .html or .svg file), to preview; else undefined. */
function pagePath(t: ToolItem): string | undefined {
  const d = t.detail;
  if (t.status !== 'done' || (d?.type !== 'diff' && d?.type !== 'file')) return undefined;
  return PAGE_FILE.test(d.path) ? d.path : undefined;
}

/** What `file.read` reads (page-sheet.tsx is loaded only when one is opened). */
export const PAGE_FILE = /\.(?:html?|svg)$/i;

/** A command that keeps running after its call returned (a dev server, a watcher). */
function isBackground(t: ToolItem): boolean {
  return t.detail?.type === 'command' && t.detail.background === true;
}

/** One running thing, in a dialog: a sub-agent's steps as they happen, or a command's output. */
function watch(chat: ChatState, id: string): void {
  openSheet(
    (close) => {
      const s = chat.items.get(id);
      const t = s?.value;
      return (
        <>
          {s && <WatchHead chat={chat} item={s} close={close} />}
          <div class="sheet-scroll watch-body">
            {s &&
              (t?.kind === 'tool' && t.name === 'Task' ? (
                <TaskCard chat={chat} item={s} full />
              ) : (
                <ToolGroup chat={chat} ids={[id]} startOpen />
              ))}
          </div>
        </>
      );
    },
    { testid: 'watch-sheet', label: 'Running', large: true },
  );
}

/** The watch sheet's head: its name, Close, and Stop while the item runs and can be stopped alone. */
function WatchHead({
  chat,
  item,
  close,
}: {
  chat: ChatState;
  item: Signal<ChatItem>;
  close: () => void;
}): JSX.Element {
  const t = item.value;
  const [stopping, setStopping] = useState(false);
  const task = t.kind === 'tool' && t.name === 'Task';
  const canStop = t.kind === 'tool' && t.status === 'running' && t.stoppable === true;
  const stop = async (): Promise<void> => {
    setStopping(true);
    try {
      await client.rpc({ t: 'chat.stopTask', sessionId: chat.sessionId, itemId: t.id });
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not stop it', 'warn');
      setStopping(false);
    }
  };
  return (
    <div class="sheet-head">
      {canStop ? (
        <GlassButton
          class="watch-stop"
          label={task ? 'Stop this agent' : 'Stop this command'}
          disabled={stopping}
          onClick={() => void stop()}
          testid="watch-stop"
        >
          <span class="stop-square" />
          {stopping ? 'Stopping' : 'Stop'}
        </GlassButton>
      ) : (
        <span class="glass-btn ghost" aria-hidden="true" />
      )}
      <h2>{t.kind === 'tool' ? (task ? t.title : 'Running') : 'Agent'}</h2>
      <GlassButton icon="close" label="Close" iconSize={18} onClick={close} testid="watch-close" />
    </div>
  );
}

/** What runs in the chat besides the agent's own step: sub-agents, commands left in the background. */
export function backgroundWork(chat: ChatState): ToolItem[] {
  const running: ToolItem[] = [];
  for (const s of chat.items.values()) {
    const t = s.value;
    if (t.kind === 'tool' && t.status === 'running' && (t.name === 'Task' || isBackground(t)))
      running.push(t);
  }
  return running;
}

/**
 * What is still running in this chat: sub-agents (with how far each is and
 * what it is doing now), and commands started in the background (those
 * outlive the turn). A click shows one live. Nothing running, nothing shown.
 */
export function RunningStrip({
  chat,
  servers,
}: {
  chat: ChatState;
  /** The chat's servers to preview: chips at the end, or a strip of their own when nothing runs. */
  servers: PreviewServer[];
}): JSX.Element | null {
  // Reading the list of rows re-runs this when one is added.
  void chat.ids.value;
  const running = backgroundWork(chat);
  if (running.length === 0) return <PreviewStrip servers={servers} />;
  return (
    <GlassSurface class="running-strip" data-testid="running-strip" aria-label="Running now">
      <Spinner size={12} />
      <span class="running-label">{running.length === 1 ? 'Running' : `${running.length} running`}</span>
      {running.map((t) => (
        <RunningChip key={t.id} chat={chat} t={t} />
      ))}
      <PreviewChips servers={servers} />
    </GlassSurface>
  );
}

function RunningChip({ chat, t }: { chat: ChatState; t: ToolItem }): JSX.Element {
  const { doing, steps } = taskProgress(chat, t);
  const task = t.name === 'Task';
  return (
    <button
      type="button"
      class="running-chip"
      data-testid="running-chip"
      title={doing || t.title}
      aria-label={`${task ? 'Agent' : 'Running'}: ${t.title}${doing ? `, ${doing}` : ''}. Open to watch.`}
      onClick={() => watch(chat, t.id)}
    >
      {!task && <Icon name={toolIcon(t.name)} size={12} stroke={2.2} />}
      <span class={`running-title ${task ? '' : 'mono'}`}>{t.title}</span>
      {task && (doing || steps > 0) && (
        <span class="running-steps" data-testid="running-steps">
          {[doing, steps > 0 ? stepsText(steps) : ''].filter(Boolean).join(' · ')}
        </span>
      )}
    </button>
  );
}

interface ToolRowProps {
  item: Signal<ChatItem>;
  nested?: boolean;
  sessionId: string;
  startOpen?: boolean;
}

/**
 * A tool call: the app's row, or a mod's own view of calls of that tool
 * (`renderTool`), with the app's row in its place when the mod's throws.
 */
export function ToolRow(props: ToolRowProps): JSX.Element | null {
  const t = props.item.value;
  const r = t.kind === 'tool' ? rendererOf(t.name) : undefined;
  if (r === undefined || t.kind !== 'tool') return <AppToolRow {...props} />;
  return (
    <div
      class={`mod-tool${props.nested === true ? ' nested' : ''}`}
      data-testid="mod-tool"
      data-tool={t.name}
      data-status={t.status}
      data-mod={r.mod}
    >
      <ModBoundary
        key={r.gen}
        mod={r.mod}
        gen={r.gen}
        what={`tool ${t.name}`}
        fallback={<AppToolRow {...props} />}
      >
        {h(r.component, toolView(t, props.sessionId))}
      </ModBoundary>
    </div>
  );
}

function AppToolRow({ item, nested, sessionId, startOpen = false }: ToolRowProps): JSX.Element | null {
  const t = item.value;
  const [open, setOpen] = useState(startOpen);
  if (t.kind !== 'tool') return null;
  const hasBody = !!(t.detail || t.output || t.input !== undefined);
  const page = pagePath(t);
  const head = (
    <button
      type="button"
      class="tool-head"
      aria-expanded={open}
      disabled={!hasBody}
      onClick={() => setOpen(!open)}
    >
      <span class={`tool-icon ti-${t.name.toLowerCase()}`}>
        <Icon name={toolIcon(t.name)} size={15} stroke={2.1} />
      </span>
      <span class="tool-label">
        <span class="tool-verb">{verb(t)}</span>
        <span class="tool-title">{t.title}</span>
      </span>
      <Meta t={t} />
      <StatusMark t={t} />
      {hasBody && <Icon name="forward" size={14} stroke={2.4} class="tool-chev" />}
    </button>
  );
  return (
    <div
      class={`tool-row ${open ? 'open' : ''} st-${t.status} ${nested ? 'nested' : ''}`}
      data-testid="chat-item-tool"
      data-tool={t.name}
      data-status={t.status}
      data-background={isBackground(t) ? 'true' : undefined}
    >
      {page === undefined ? (
        head
      ) : (
        <div class="tool-line">
          {head}
          <button
            type="button"
            class="tool-preview"
            aria-label={`Preview ${page}`}
            data-testid="tool-preview"
            onClick={() => void import('./page-sheet').then((m) => m.openPageFile(sessionId, page))}
          >
            Preview
          </button>
        </div>
      )}
      {t.images?.length ? <Thumbs pics={picsOf(sessionId, t.images)} variant="tool" /> : null}
      {open && (
        <div class="tool-body">
          {t.detail && t.detail.type !== 'command' && <DetailView detail={t.detail} />}
          {t.detail?.type === 'command' && <CommandBox command={t.detail.command} cwd={t.detail.cwd} />}
          {t.output !== undefined &&
            t.output !== '' &&
            (t.detail?.type !== 'diff' || t.status === 'error') && (
              <Output text={t.output} truncated={t.outputTruncated} />
            )}
          {t.output === '' && t.status === 'done' && t.name === 'Bash' && (
            <div class="tool-note">No output</div>
          )}
          {!t.detail && t.output === undefined && t.input !== undefined && <Json value={t.input} />}
          {!t.detail && t.output !== undefined && t.input !== undefined && (
            <details class="tool-input">
              <summary>Input</summary>
              <Json value={t.input} />
            </details>
          )}
        </div>
      )}
    </div>
  );
}

/** Consecutive tool calls share one card; long runs collapse to a summary. */
export function ToolGroup({
  chat,
  ids,
  startOpen = false,
}: {
  chat: ChatState;
  ids: string[];
  /** The rows start opened (their output in view). */
  startOpen?: boolean;
}): JSX.Element {
  const items = ids.map((id) => chat.items.get(id)).filter((x): x is Signal<ChatItem> => !!x);
  const tools = items.map((s) => s.value).filter((x): x is ToolItem => x.kind === 'tool');
  const running = tools.some((t) => t.status === 'running');
  const collapsible = items.length >= 4;
  const [expanded, setExpanded] = useState(false);
  const visible = collapsible && !expanded ? items.slice(-2) : items;
  // Every call drawn by a mod: no card around them, each mod draws its own.
  const bare = !collapsible && tools.length === items.length && tools.every((t) => rendererOf(t.name));
  return (
    <div class={`tool-group${bare ? ' bare' : ''}`} data-testid="tool-group">
      {collapsible && (
        <button
          type="button"
          class="tool-summary"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          <span class="tool-stack" aria-hidden="true">
            {tools.slice(0, 3).map((t) => (
              <span key={t.id} class={`tool-icon ti-${t.name.toLowerCase()}`}>
                <Icon name={toolIcon(t.name)} size={13} stroke={2.2} />
              </span>
            ))}
          </span>
          <span class="tool-summary-text">{summarize(tools)}</span>
          {running && <Spinner size={14} />}
          <Icon name={expanded ? 'up' : 'down'} size={14} stroke={2.4} class="tool-chev" />
        </button>
      )}
      {visible.map((s) => (
        <ToolRow key={s.value.id} item={s} sessionId={chat.sessionId} startOpen={startOpen} />
      ))}
    </div>
  );
}

/** Todo list as its own card, always visible. */
export function TodoCard({ item }: { item: Signal<ChatItem> }): JSX.Element | null {
  const t = item.value;
  if (t.kind !== 'tool' || t.detail?.type !== 'todos') return null;
  const todos = t.detail.todos;
  const done = todos.filter((x) => x.status === 'completed').length;
  return (
    <div class="todo-card" data-testid="chat-item-todo">
      <div class="todo-head">
        <Icon name="list" size={16} stroke={2.1} />
        <span>Plan</span>
        <span class="todo-progress">
          {done} of {todos.length}
        </span>
        <span class="todo-bar" style={{ '--p': String(todos.length ? done / todos.length : 0) }} />
      </div>
      <TodoList todos={todos} />
    </div>
  );
}

/** One thing a sub-agent did or said, inside its card. */
function TaskChild({ chat, id }: { chat: ChatState; id: string }): JSX.Element | null {
  const s = chat.items.get(id);
  if (!s) return null;
  const item = s.value;
  if (item.kind === 'tool') {
    // A sub-agent's own sub-agent: a card of its own, with what it did inside.
    return item.name === 'Task' ? (
      <TaskCard chat={chat} item={s} />
    ) : (
      <ToolRow item={s} nested sessionId={chat.sessionId} />
    );
  }
  if (item.kind === 'text') {
    return item.text.trim() === '' ? null : (
      <div class="task-say" data-testid="task-say">
        <Markdown text={item.text} />
      </div>
    );
  }
  if (item.kind === 'thinking') {
    return (
      <div class="task-thought" data-testid="task-thought">
        {item.text}
      </div>
    );
  }
  return null;
}

/** What a sub-agent is doing right now, and how far it is ("Running ls · 3 steps"). */
function taskProgress(chat: ChatState, t: ToolItem): { doing: string; steps: number } {
  const kids = childrenOf(chat, t.id).value;
  const steps = kids.filter((id) => chat.kinds.get(id) === 'tool').length;
  const now = kids
    .map((id) => chat.items.get(id)?.value)
    .findLast((k) => k !== undefined && activityOf(k) !== '');
  return { doing: now ? activityOf(now) : '', steps };
}

const stepsText = (n: number): string => `${n} ${n === 1 ? 'step' : 'steps'}`;

/**
 * A sub-agent in the chat: one compact card with its name, what it is doing now (or
 * how many steps it took) and, once done, its report. A tap opens it full screen, to
 * watch it work or read everything it did. `full` is that view: its brief, every
 * step and what it said, in order, and the report.
 */
export function TaskCard({
  chat,
  item,
  full = false,
}: {
  chat: ChatState;
  item: Signal<ChatItem>;
  full?: boolean;
}): JSX.Element | null {
  const t = item.value;
  const kids = childrenOf(chat, t.id).value;
  if (t.kind !== 'tool') return null;
  const running = t.status === 'running';
  const { doing, steps } = taskProgress(chat, t);
  // The report is the sub-agent's last message: shown once, as the report.
  const report = running ? '' : (t.output ?? '').trim();
  if (!full) {
    const status = running
      ? [doing || 'Starting', steps > 0 ? stepsText(steps) : ''].filter(Boolean).join(' · ')
      : t.status === 'error'
        ? `Failed · ${stepsText(steps)}`
        : t.status === 'denied'
          ? 'Stopped'
          : `Done · ${stepsText(steps)}`;
    return (
      <div class={`task-card compact st-${t.status}`} data-testid="chat-item-task" data-status={t.status}>
        <button
          type="button"
          class="task-head"
          onClick={() => watch(chat, t.id)}
          aria-label={`Open the agent: ${t.title}`}
          data-testid="task-open"
        >
          <span class="task-main">
            <span class="task-name">
              <span class="tool-verb">Agent</span>
              <span class="task-title">{t.title}</span>
            </span>
            <span class="task-status" data-testid="task-status">
              {status}
            </span>
          </span>
          <StatusMark t={t} />
          <Icon name="forward" size={14} stroke={2.4} class="tool-chev" />
        </button>
        {report !== '' && (
          <div class="task-result clamp">
            <Markdown text={report} />
          </div>
        )}
      </div>
    );
  }
  const prompt = t.input && typeof t.input === 'object' && 'prompt' in t.input ? String(t.input.prompt) : '';
  const shown = kids.filter((id) => {
    const k = chat.items.get(id)?.value;
    return !(report !== '' && k?.kind === 'text' && k.text.trim() === report);
  });
  return (
    <div class={`task-full st-${t.status}`} data-testid="chat-item-task" data-status={t.status}>
      <div class="task-status-line">
        {running ? <Spinner size={13} /> : <StatusMark t={t} />}
        <span data-testid="task-status">
          {running ? doing || 'Starting' : t.status === 'error' ? 'Failed' : 'Done'}
        </span>
        <span class="task-count">{stepsText(steps)}</span>
      </div>
      {prompt && <div class="task-prompt">{prompt}</div>}
      {shown.length > 0 && (
        <div class="task-children">
          {shown.map((id) => (
            <TaskChild key={id} chat={chat} id={id} />
          ))}
        </div>
      )}
      {report !== '' && (
        <div class="task-result">
          <Markdown text={report} />
        </div>
      )}
    </div>
  );
}
