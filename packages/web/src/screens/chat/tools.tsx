import { createContext, h, type JSX, type RefObject } from 'preact';
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { signal, type Signal } from '@preact/signals';
import type { ChatItem, PreviewServer, ToolDetail, ToolItem } from '@wandr/protocol';
import { ansiLines, ansiText, escapeHtml } from '../../lib/ansi';
import { isRecord } from '../../lib/guards';
import { load, save } from '../../lib/storage';
import { copyText } from '../../lib/util';
import { wide } from '../../ui/drawer';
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
import { ThinkingBlock } from './items';
import { useReveal } from './find';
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

/** Lines of a long output in view before the rest is asked for. */
const OUTPUT_LINES = 24;

/** Inside the sheet that watches one running thing: its output whole, the sheet following it. */
const Watching = createContext(false);

/** Copies `text`, and says so. */
function copy(text: string): void {
  void copyText(text).then((ok) => ok && toast('Copied', 'check'));
}

/** A button that copies, shown when the pointer is over what it copies (none on a touch screen). */
function HoverCopy({
  label,
  text,
  class: cls = '',
}: {
  label: string;
  text: () => string;
  class?: string;
}): JSX.Element {
  return (
    <button
      type="button"
      class={`hover-copy ${cls}`}
      aria-label={label}
      title={label}
      onClick={(e) => {
        e.stopPropagation();
        copy(text());
      }}
    >
      <Icon name="copy" size={13} stroke={2} />
    </button>
  );
}

const more = (n: number, where: string): string => `Show ${n} ${where} ${n === 1 ? 'line' : 'lines'}`;

/**
 * What a step printed. A long one shows its first lines, or for a command its last ones
 * (where errors and the latest progress are), and the rest on request. A command's output
 * keeps its end in view as it grows, until the reader scrolls up in it.
 */
export function Output({
  id,
  text,
  truncated,
  ansi = true,
  tail = false,
}: {
  /** The step's id: the search opens the whole output when it shows the step. */
  id?: string;
  text: string;
  truncated?: boolean;
  ansi?: boolean;
  tail?: boolean;
}): JSX.Element {
  const watching = useContext(Watching);
  const limit = watching ? 2000 : OUTPUT_LINES;
  const [all, setAll] = useState(false);
  useReveal(
    (m) => m.id === id,
    () => setAll(true),
  );
  const rows = useMemo(() => {
    const out = ansi ? ansiLines(text) : text.split('\n').map(escapeHtml);
    // The line end after the last line is not one more (empty) line.
    if (out.length > 1 && out.at(-1) === '') out.pop();
    return out;
  }, [text, ansi]);
  const hidden = rows.length > limit && !all ? rows.length - limit : 0;
  const html = (hidden === 0 ? rows : tail ? rows.slice(-limit) : rows.slice(0, limit)).join('\n');
  const preRef = useRef<HTMLPreElement>(null);
  const pinnedRef = useRef(true);
  useLayoutEffect(() => {
    const el = preRef.current;
    if (el && tail && pinnedRef.current) el.scrollTop = el.scrollHeight;
  }, [html, tail]);
  return (
    <div class="tool-output">
      {hidden > 0 && tail && (
        <button type="button" class="tool-more top" onClick={() => setAll(true)} data-testid="output-earlier">
          {more(hidden, 'earlier')}
        </button>
      )}
      <pre
        ref={preRef}
        dangerouslySetInnerHTML={{ __html: html }}
        onScroll={
          tail
            ? (e) => {
                const el = e.currentTarget;
                pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 8;
              }
            : undefined
        }
      />
      <HoverCopy class="out-copy" label="Copy the output" text={() => (ansi ? ansiText(text) : text)} />
      {hidden > 0 && !tail && (
        <button type="button" class="tool-more" onClick={() => setAll(true)}>
          {more(hidden, 'more')}
        </button>
      )}
      {truncated && hidden === 0 && <div class="tool-note">Output truncated by the host</div>}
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

/** The diff's file type, from its path or the patch's own header: a language to highlight it in. */
function langOf(path: string | undefined, patch: string): string | undefined {
  const file =
    path ??
    /^\+\+\+ b\/(.+)$/m.exec(patch)?.[1] ??
    /^--- a\/(.+)$/m.exec(patch)?.[1] ??
    /^diff --git a\/\S+ b\/(\S+)/m.exec(patch)?.[1];
  return file ? /\.(\w+)$/.exec(file)?.[1]?.toLowerCase() : undefined;
}

/** Highlighted HTML cut into lines, each closing the spans still open and the next reopening them. */
function splitHtml(html: string): string[] {
  const out: string[] = [];
  const open: string[] = [];
  let cur = '';
  for (const [t] of html.matchAll(/<span[^>]*>|<\/span>|\n|[^<\n]+/g)) {
    if (t === '\n') {
      out.push(cur + '</span>'.repeat(open.length));
      cur = open.join('');
      continue;
    }
    if (t.startsWith('<span')) open.push(t);
    else if (t === '</span>') open.pop();
    cur += t;
  }
  out.push(cur + '</span>'.repeat(open.length));
  return out;
}

/**
 * Each line of the diff highlighted, by its key: hunk by hunk, the old side and the new side
 * each as the code they are. Null for a language the highlighter does not know.
 */
async function highlightDiff(lines: DiffLine[], lang: string): Promise<Map<string, string> | null> {
  // The highlighter comes with the Markdown module, loaded on demand (not on the first screen).
  const { highlightCode } = await import('./markdown');
  if ((await highlightCode('', lang)) === null) return null;
  const hunks: DiffLine[][] = [[]];
  for (const l of lines) {
    if (l.kind === 'hunk') hunks.push([]);
    else hunks.at(-1)?.push(l);
  }
  // Each side of each hunk; the new side after the old, so a line both have (context) is the new one's.
  const parts = hunks.flatMap((hunk) => [
    hunk.filter((l) => l.kind !== 'add'),
    hunk.filter((l) => l.kind !== 'del'),
  ]);
  const htmls = await Promise.all(
    parts.map((part) => highlightCode(part.map((l) => l.text).join('\n'), lang)),
  );
  const out = new Map<string, string>();
  for (const [p, part] of parts.entries()) {
    const html = htmls[p];
    if (html) for (const [i, line] of splitHtml(html).entries()) out.set(part[i]?.key ?? '', line);
  }
  return out;
}

interface SplitRow {
  key: string;
  hunk?: DiffLine;
  left?: DiffLine;
  right?: DiffLine;
}

/** The diff side by side: what was removed beside what replaced it, context on both sides. */
function pairUp(lines: DiffLine[]): SplitRow[] {
  const rows: SplitRow[] = [];
  let dels: DiffLine[] = [];
  let adds: DiffLine[] = [];
  const flush = (): void => {
    for (let i = 0; i < Math.max(dels.length, adds.length); i++) {
      const left = dels[i];
      const right = adds[i];
      rows.push({
        key: `p${(left ?? right)?.key ?? i}`,
        ...(left ? { left } : {}),
        ...(right ? { right } : {}),
      });
    }
    dels = [];
    adds = [];
  };
  for (const l of lines) {
    if (l.kind === 'del') {
      if (adds.length > 0) flush();
      dels.push(l);
    } else if (l.kind === 'add') adds.push(l);
    else {
      flush();
      rows.push(l.kind === 'hunk' ? { key: l.key, hunk: l } : { key: l.key, left: l, right: l });
    }
  }
  flush();
  return rows;
}

/** Side by side (where the window is wide enough) or in one column: the reader's choice, kept. */
const diffSplit = signal(load('pc.diffSplit', false, (v): v is boolean => typeof v === 'boolean'));

function DiffText({ l, hl }: { l: DiffLine; hl: Map<string, string> | null }): JSX.Element {
  const html = hl?.get(l.key);
  return (
    <>
      <span class="d-s">{l.kind === 'add' ? '+' : l.kind === 'del' ? '−' : ' '}</span>
      {html === undefined ? l.text : <span class="d-code" dangerouslySetInnerHTML={{ __html: html }} />}
    </>
  );
}

/** One side of a row side by side: its line number and its text, or nothing on that side. */
function Side({ l, n, hl }: { l?: DiffLine; n?: number; hl: Map<string, string> | null }): JSX.Element {
  const cls = `s-${l?.kind ?? 'none'}`;
  return (
    <>
      <td class={`d-n ${cls}`}>{n}</td>
      <td class={`d-t ${cls}`}>{l && <DiffText l={l} hl={hl} />}</td>
    </>
  );
}

export function DiffView({
  patch,
  path,
  max = 60,
}: {
  patch: string;
  /** The file's path, for its language (else the patch's header says). */
  path?: string;
  max?: number;
}): JSX.Element {
  const lines = useMemo(() => parsePatch(patch), [patch]);
  const [all, setAll] = useState(false);
  const [hl, setHl] = useState<Map<string, string> | null>(null);
  const lang = langOf(path, patch);
  useEffect(() => {
    setHl(null);
    if (lang === undefined) return undefined;
    const gone = new AbortController();
    void (async () => {
      const m = await highlightDiff(lines, lang);
      if (!gone.signal.aborted) setHl(m);
    })();
    return () => gone.abort();
  }, [lines, lang]);
  const split = diffSplit.value && wide.value;
  const rows = useMemo(() => (split ? pairUp(lines) : null), [split, lines]);
  const total = rows ? rows.length : lines.length;
  return (
    <div class={`diff${hl ? ' hl' : ''}${split ? ' split' : ''}`} data-testid="diff-view" data-split={split}>
      {wide.value && (
        <button
          type="button"
          class="diff-mode"
          aria-pressed={split}
          aria-label={split ? 'Show in one column' : 'Show side by side'}
          title={split ? 'One column' : 'Side by side'}
          data-testid="diff-split"
          onClick={() => {
            diffSplit.value = !diffSplit.value;
            save('pc.diffSplit', diffSplit.value);
          }}
        >
          <Icon name="split" size={13} stroke={2.1} />
        </button>
      )}
      <div class="diff-scroll">
        <table>
          {/* Fixed columns side by side: a hunk's line (one cell over three) does not set them. */}
          {rows && (
            <colgroup>
              <col class="c-n" />
              <col />
              <col class="c-n" />
              <col />
            </colgroup>
          )}
          <tbody>
            {rows
              ? (all ? rows : rows.slice(0, max)).map((r) =>
                  r.hunk ? (
                    <tr key={r.key} class="d-hunk">
                      <td class="d-n" aria-hidden="true">
                        {' '}
                      </td>
                      <td class="d-t" colSpan={3}>
                        {r.hunk.text || '⋯'}
                      </td>
                    </tr>
                  ) : (
                    <tr key={r.key}>
                      <Side l={r.left} n={r.left?.a} hl={hl} />
                      <Side l={r.right} n={r.right?.b} hl={hl} />
                    </tr>
                  ),
                )
              : (all ? lines : lines.slice(0, max)).map((l) =>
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
                        <DiffText l={l} hl={hl} />
                      </td>
                    </tr>
                  ),
                )}
          </tbody>
        </table>
      </div>
      {total > max && !all && (
        <button type="button" class="tool-more" onClick={() => setAll(true)}>
          Show {total - max} more lines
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
      <HoverCopy class="cmd-copy" label="Copy the command" text={() => command} />
    </div>
  );
}

export function DetailView({ detail }: { detail: ToolDetail }): JSX.Element {
  switch (detail.type) {
    case 'command':
      return <CommandBox command={detail.command} cwd={detail.cwd} />;
    case 'diff':
      return <DiffView patch={detail.patch} path={detail.path} />;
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
      return (
        <Watching.Provider value>
          {s && <WatchHead chat={chat} item={s} close={close} />}
          {s ? <WatchBody chat={chat} item={s} /> : <div class="sheet-scroll watch-body" />}
        </Watching.Provider>
      );
    },
    { testid: 'watch-sheet', label: 'Running', large: true },
  );
}

/**
 * Keeps the end of a scroller in view while `on` and what is in it (its first child) grows,
 * until the reader scrolls up; back at the end, it follows again.
 */
function useFollow(ref: RefObject<HTMLElement | null>, on: boolean): void {
  useEffect(() => {
    const el = ref.current;
    const inner = el?.firstElementChild;
    if (!on || !el || !inner) return undefined;
    let pinned = true;
    let lastTop = el.scrollTop;
    const toEnd = (): void => {
      el.scrollTop = el.scrollHeight;
      lastTop = el.scrollTop;
    };
    const onScroll = (): void => {
      const top = el.scrollTop;
      if (el.scrollHeight - top - el.clientHeight < 8) pinned = true;
      else if (top < lastTop) pinned = false;
      lastTop = top;
    };
    const ro = new ResizeObserver(() => {
      // A scroll up whose event has not come yet (it comes after this callback, in the
      // same frame) still counts: the reader moved, so the view stays where they put it.
      // (Content that shrank pulls the top back too, but then the view is still at its end.)
      const top = el.scrollTop;
      if (top < lastTop - 1 && el.scrollHeight - top - el.clientHeight >= 8) pinned = false;
      if (pinned) toEnd();
    });
    ro.observe(inner);
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      ro.disconnect();
      el.removeEventListener('scroll', onScroll);
    };
  }, [ref, on]);
}

/** The watch sheet's body: the sub-agent's whole view, or the command and its output, followed while it runs. */
function WatchBody({ chat, item }: { chat: ChatState; item: Signal<ChatItem> }): JSX.Element {
  const t = item.value;
  const ref = useRef<HTMLDivElement>(null);
  useFollow(ref, t.kind === 'tool' && t.status === 'running');
  return (
    <div class="sheet-scroll watch-body" ref={ref} data-testid="watch-body">
      <div class="watch-content">
        {t.kind === 'tool' && t.name === 'Task' ? (
          <TaskCard chat={chat} item={item} full />
        ) : (
          <ToolGroup chat={chat} ids={[t.id]} startOpen />
        )}
      </div>
    </div>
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
      class="mod-tool"
      data-testid="mod-tool"
      data-item={t.id}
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

/** A step that runs a command: its output is read from the end. */
const isCommand = (t: ToolItem): boolean => t.name === 'Bash' || t.detail?.type === 'command';

/**
 * Whether the step's detail shows everything its input says. When it does not (a command line
 * made from the step's title, a read of part of a file, a search's options), the raw input can
 * be opened under it.
 */
function detailShowsInput(t: ToolItem): boolean {
  const d = t.detail;
  const input = t.input;
  if (d === undefined || input === undefined || input === null) return true;
  if (d.type === 'diff' || d.type === 'todos' || d.type === 'document') return true;
  const values = typeof input === 'object' ? Object.values(input) : [input];
  // A command: shown as given (its description and options are not what it does).
  if (d.type === 'command') return values.some((v) => v === d.command);
  const shown = (
    d.type === 'file' ? [d.path, d.content] : d.type === 'search' ? [d.query, d.path] : [d.url]
  ).filter((x): x is string => !!x);
  // A path may be shown relative to the chat's folder, a file's content cut short.
  const covered = (v: string): boolean =>
    shown.some((x) => x === v || x.endsWith(v) || v.endsWith(x) || v.startsWith(x));
  return values.every(
    (v) => v === undefined || v === null || v === '' || v === false || (typeof v === 'string' && covered(v)),
  );
}

function AppToolRow({ item, sessionId, startOpen = false }: ToolRowProps): JSX.Element | null {
  const t = item.value;
  const [open, setOpen] = useState(startOpen);
  useReveal(
    (m) => m.id === t.id,
    () => setOpen(true),
  );
  if (t.kind !== 'tool') return null;
  const hasBody = !!(t.detail || t.output || t.input !== undefined);
  const command = isCommand(t);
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
      class={`tool-row ${open ? 'open' : ''} st-${t.status}`}
      data-testid="chat-item-tool"
      data-item={t.id}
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
              <Output id={t.id} text={t.output} truncated={t.outputTruncated} tail={command} />
            )}
          {/* Agents leave out the output of a command that printed nothing, or send it empty. */}
          {!t.output && t.status === 'done' && command && <div class="tool-note">No output</div>}
          {!t.detail && t.output === undefined && t.input !== undefined && <Json value={t.input} />}
          {t.input !== undefined && (t.detail ? !detailShowsInput(t) : t.output !== undefined) && (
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
  useReveal(
    (m) => ids.includes(m.top) || ids.includes(m.id),
    () => setExpanded(true),
  );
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
    <div class="todo-card" data-testid="chat-item-todo" data-item={t.id}>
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

/** One thing a sub-agent said or thought, or a sub-agent of its own, inside its view. */
function TaskChild({ chat, id }: { chat: ChatState; id: string }): JSX.Element | null {
  const s = chat.items.get(id);
  if (!s) return null;
  const item = s.value;
  // A sub-agent's own sub-agent: a card of its own, with what it did inside.
  if (item.kind === 'tool') return <TaskCard chat={chat} item={s} />;
  if (item.kind === 'text') {
    const said = item.text.trim() !== '';
    return !said && !item.images?.length ? null : (
      <div class="task-say" data-testid="task-say" data-item={id}>
        {said && <Markdown text={item.text} />}
        {item.images?.length ? <Thumbs pics={picsOf(chat.sessionId, item.images)} variant="inline" /> : null}
      </div>
    );
  }
  // Folded, as in the chat: a sub-agent that thinks a lot is not a wall of it.
  if (item.kind === 'thinking') return <ThinkingBlock item={s} testid="task-thought" />;
  return null;
}

/** A sub-agent's steps in order, consecutive tool calls in one group as in the chat (sub-agents stand alone). */
function runsOf(chat: ChatState, ids: string[]): Array<string | string[]> {
  const out: Array<string | string[]> = [];
  let run: string[] | null = null;
  for (const id of ids) {
    // What an item is never changes: no need to follow it.
    const item = chat.items.get(id)?.peek();
    if (item?.kind === 'tool' && item.name !== 'Task') {
      if (!run) {
        run = [];
        out.push(run);
      }
      run.push(id);
    } else {
      run = null;
      out.push(id);
    }
  }
  return out;
}

/** What a sub-agent was asked: its prompt (Claude Code, Grok Build) or its task (others). */
function briefOf(input: unknown): string {
  const brief = isRecord(input) ? (input.prompt ?? input.task) : undefined;
  return typeof brief === 'string' ? brief : '';
}

/** What a call that starts a sub-agent in the background answers at once: not its report. */
const LAUNCHED = /^(?:Async agent launched|Subagent started in background)/;

/**
 * A finished sub-agent's report: what its call returned, or (when that is empty, or only says
 * it was started in the background) the last thing it said.
 */
function reportOf(chat: ChatState, t: ToolItem, kids: string[]): string {
  const out = (t.output ?? '').trim();
  if (out !== '' && !LAUNCHED.test(out)) return out;
  for (let i = kids.length - 1; i >= 0; i--) {
    const k = chat.items.get(kids[i] ?? '')?.value;
    if (k?.kind === 'text' && k.text.trim() !== '') return k.text.trim();
  }
  return '';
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
  const report = running ? '' : reportOf(chat, t, kids);
  if (!full) {
    const status = running
      ? [doing || 'Starting', steps > 0 ? stepsText(steps) : ''].filter(Boolean).join(' · ')
      : t.status === 'error'
        ? `Failed · ${stepsText(steps)}`
        : t.status === 'denied'
          ? 'Stopped'
          : `Done · ${stepsText(steps)}`;
    return (
      <div
        class={`task-card compact st-${t.status}`}
        data-testid="chat-item-task"
        data-status={t.status}
        data-item={t.id}
      >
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
  const prompt = briefOf(t.input);
  const shown = kids.filter((id) => {
    const k = chat.items.get(id)?.value;
    return !(report !== '' && k?.kind === 'text' && k.text.trim() === report);
  });
  return (
    <div
      class={`task-full st-${t.status}`}
      data-testid="chat-item-task"
      data-status={t.status}
      data-item={t.id}
    >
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
          {runsOf(chat, shown).map((r) =>
            typeof r === 'string' ? (
              <TaskChild key={r} chat={chat} id={r} />
            ) : (
              <ToolGroup key={`g:${r[0] ?? ''}`} chat={chat} ids={r} />
            ),
          )}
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
