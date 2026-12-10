import type { JSX } from 'preact';
import { useEffect, useRef } from 'preact/hooks';
import { signal, useSignalEffect } from '@preact/signals';
import type { ChatItem } from '@wandr/protocol';
import type { ChatState } from '../../lib/state';
import { ansiText } from '../../lib/ansi';
import { Icon } from '../../ui/icons';

/**
 * Find in the chat (⌘F): every item of the transcript whose text has the query, not only
 * the part of it that is mounted. One match is one item; within it every occurrence is
 * marked, and the view opens whatever folds the item away to show it.
 */

/** A matching item, and the transcript row it is in (itself, or the sub-agent it belongs to). */
export interface Match {
  id: string;
  top: string;
}

/** The match shown now: the rows that fold it away (work line, group, the row itself) open. */
export const revealed = signal<Match | null>(null);

/** Calls `open` when the search shows an item `has` says is inside this view. */
export function useReveal(has: (m: Match) => boolean, open: () => void): void {
  useSignalEffect(() => {
    const m = revealed.value;
    if (m && has(m)) open();
  });
}

/** The words an item shows (or shows once opened), as plain text. */
function textOf(item: ChatItem): string {
  switch (item.kind) {
    case 'user':
    case 'text':
    case 'thinking':
    case 'notice':
      return item.text;
    case 'tool': {
      const d = item.detail;
      const parts = [item.title];
      if (d?.type === 'command') parts.push(d.command);
      else if (d?.type === 'diff') parts.push(d.patch);
      else if (d?.type === 'file' && d.content) parts.push(d.content);
      else if (d?.type === 'search') parts.push(d.query);
      else if (d?.type === 'url') parts.push(d.url);
      else if (d?.type === 'todos') parts.push(...d.todos.map((t) => t.text));
      else if (d?.type === 'document') parts.push(d.title, d.summary ?? '', d.text ?? '');
      if (item.output)
        parts.push(
          item.output.includes('\x1b') || item.output.includes('\r') ? ansiText(item.output) : item.output,
        );
      return parts.join('\n');
    }
    case 'permission':
      return item.title;
    case 'question':
      return item.questions
        .map((q) => `${q.question}\n${q.options.map((o) => o.label).join('\n')}`)
        .join('\n');
    case 'turn':
      return '';
    default: {
      const never: never = item;
      return never;
    }
  }
}

/** Every item that has `query` (any case), in the order of the transcript; a sub-agent's steps follow its card. */
export function findMatches(chat: ChatState, query: string): Match[] {
  const q = query.toLowerCase();
  if (!q) return [];
  const out: Match[] = [];
  const visit = (id: string, top: string): void => {
    const item = chat.items.get(id)?.peek();
    if (item && textOf(item).toLowerCase().includes(q)) out.push({ id, top });
    for (const child of chat.children.get(id)?.peek() ?? []) visit(child, top);
  };
  for (const id of chat.ids.peek()) visit(id, id);
  return out;
}

// ------------------------------------------------------------ marking

/** Where the browser marks text without changing the page (older browsers: none, the view still moves). */
const highlights = (): HighlightRegistry | null =>
  typeof Highlight === 'function' && 'highlights' in CSS ? CSS.highlights : null;

/** Every occurrence of `query` in the text under `root`, as ranges. */
function rangesIn(root: Element, query: string): Range[] {
  const q = query.toLowerCase();
  const out: Range[] = [];
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    const text = (n.nodeValue ?? '').toLowerCase();
    for (let at = text.indexOf(q); at >= 0; at = text.indexOf(q, at + q.length)) {
      const r = document.createRange();
      r.setStart(n, at);
      r.setEnd(n, at + q.length);
      out.push(r);
    }
  }
  return out;
}

/** Marks the occurrences in `root` (the first one as the current one) and returns that one. */
export function mark(root: Element, query: string): Range | undefined {
  const ranges = rangesIn(root, query);
  const h = highlights();
  if (h) {
    h.set('wandr-find', new Highlight(...ranges));
    if (ranges[0]) h.set('wandr-find-current', new Highlight(ranges[0]));
    else h.delete('wandr-find-current');
  }
  return ranges[0];
}

export function unmark(): void {
  const h = highlights();
  h?.delete('wandr-find');
  h?.delete('wandr-find-current');
}

/** Scrolls every scroller between `target` and the chat's so that `target` is in the middle of it. */
export function centerIn(scroller: HTMLElement, target: Range | Element): void {
  const el = target instanceof Range ? target.startContainer.parentElement : target;
  // An output or a diff scrolls on its own: bring the match into its view first.
  for (let p = el?.parentElement; p && p !== scroller; p = p.parentElement) {
    if (p.scrollHeight > p.clientHeight + 1 && getComputedStyle(p).overflowY !== 'visible') {
      const r = target.getBoundingClientRect();
      const box = p.getBoundingClientRect();
      p.scrollTop += r.top - box.top - p.clientHeight / 2;
    }
  }
  const r = target.getBoundingClientRect();
  const box = scroller.getBoundingClientRect();
  scroller.scrollTop += r.top - box.top - scroller.clientHeight / 2 + r.height / 2;
}

// ------------------------------------------------------------ the bar

export function FindBar({
  query,
  setQuery,
  at,
  count,
  focus,
  step,
  close,
}: {
  query: string;
  setQuery: (q: string) => void;
  /** The current match (0-based), or -1 when there is none. */
  at: number;
  count: number;
  /** Changes each time ⌘F is pressed: the field takes the keyboard again. */
  focus: number;
  step: (by: 1 | -1) => void;
  close: () => void;
}): JSX.Element {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, [focus]);
  return (
    <div class="find-anchor">
      <search class="find-bar glass glass-regular" data-testid="find-bar">
        <Icon name="search" size={14} stroke={2.2} />
        <input
          ref={ref}
          class="find-input"
          type="search"
          placeholder="Find in chat"
          aria-label="Find in chat"
          value={query}
          data-testid="find-input"
          onInput={(e) => setQuery(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              step(e.shiftKey ? -1 : 1);
            } else if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              close();
            }
          }}
        />
        <span class="find-count" data-testid="find-count" aria-live="polite">
          {query ? (count ? `${at + 1} of ${count}` : 'None') : ''}
        </span>
        <button
          type="button"
          class="find-btn"
          aria-label="Previous match"
          disabled={count === 0}
          onClick={() => step(-1)}
          data-testid="find-prev"
        >
          <Icon name="up" size={14} stroke={2.4} />
        </button>
        <button
          type="button"
          class="find-btn"
          aria-label="Next match"
          disabled={count === 0}
          onClick={() => step(1)}
          data-testid="find-next"
        >
          <Icon name="down" size={14} stroke={2.4} />
        </button>
        <button type="button" class="find-btn" aria-label="Close" onClick={close} data-testid="find-close">
          <Icon name="close" size={13} stroke={2.4} />
        </button>
      </search>
    </div>
  );
}
