import type { JSX } from 'preact';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { resolvedTheme } from '../../lib/theme';
import { toast } from '../../ui/overlay';
import { copyText, haptic } from '../../lib/util';
import type * as Md from './markdown';

type MdModule = typeof Md;
let mod: MdModule | null = null;
let loading: Promise<MdModule> | null = null;

function loadMd(): Promise<MdModule> {
  loading ??= (async () => {
    mod = await import('./markdown');
    return mod;
  })();
  return loading;
}

async function copyCode(btn: HTMLButtonElement): Promise<void> {
  const code = btn.closest('.code-block')?.querySelector('code')?.textContent ?? '';
  if (!(await copyText(code))) return;
  haptic('success');
  btn.textContent = 'Copied';
  btn.classList.add('done');
  setTimeout(() => {
    btn.textContent = 'Copy';
    btn.classList.remove('done');
  }, 1400);
  toast('Copied', 'check');
}

function onMdClick(e: MouseEvent): void {
  const t = e.target;
  const btn = t instanceof Element ? t.closest<HTMLButtonElement>('[data-copy]') : null;
  if (btn) void copyCode(btn);
  // A diagram: its source instead, and back.
  const source = t instanceof Element ? t.closest<HTMLButtonElement>('[data-diagram-source]') : null;
  const block = source?.closest<HTMLElement>('[data-diagram]');
  if (source && block) {
    const show = block.dataset['source'] !== '1';
    block.dataset['source'] = show ? '1' : '';
    source.setAttribute('aria-pressed', String(show));
    source.textContent = show ? 'Diagram' : 'Source';
  }
  // A page: its source instead, and back; or the page full screen.
  const pageSource = t instanceof Element ? t.closest<HTMLButtonElement>('[data-page-source]') : null;
  const page = pageSource?.closest<HTMLElement>('[data-page]');
  if (pageSource && page) {
    const show = page.dataset['source'] !== '1';
    page.dataset['source'] = show ? '1' : '';
    pageSource.setAttribute('aria-pressed', String(show));
    pageSource.textContent = show ? 'Preview' : 'Source';
  }
  const pageOpen =
    t instanceof Element
      ? t.closest<HTMLElement>('[data-page-open]')?.closest<HTMLElement>('[data-page]')
      : null;
  const opened = pageOpen && mod?.pageOf(pageOpen);
  if (opened) void import('./page-sheet').then((m) => m.openPage('Page', () => Promise.resolve(opened)));
  const doc = t instanceof Element ? t.closest<HTMLElement>('[data-doc]') : null;
  if (doc?.dataset['doc'] !== undefined) {
    e.preventDefault();
    const path = doc.dataset['doc'];
    // The chat it is in (a document shown beside or over a chat says which): a path
    // relative to its folder is read there.
    const sessionId = doc.closest<HTMLElement>('[data-session-id]')?.dataset['sessionId'] || undefined;
    // Loaded here, not imported: the document viewer itself renders Markdown.
    void import('./documents').then((m) => m.openDocumentAt(path, sessionId));
  }
}

/** Ensures the markdown chunk is loaded; re-renders the caller when it arrives. */
function useMd(): MdModule | null {
  const [m, setM] = useState<MdModule | null>(mod);
  useEffect(() => {
    if (m) return undefined;
    let alive = true;
    const run = async (): Promise<void> => {
      const x = await loadMd();
      if (alive) setM(x);
    };
    void run();
    return () => {
      alive = false;
    };
  }, [m]);
  return m;
}

/** Makes `have` match `want` (same kind of node), changing only what differs. */
function morphNode(have: Node, want: Node): void {
  if (!(have instanceof Element) || !(want instanceof Element)) {
    if (have.nodeValue !== want.nodeValue) have.nodeValue = want.nodeValue;
    return;
  }
  // A page that did not change: its frame stays, running (sameNode rebuilds one that did).
  if (have.hasAttribute('data-page')) return;
  for (const name of have.getAttributeNames())
    // A <details> the reader opened stays open.
    if (!want.hasAttribute(name) && !(name === 'open' && have.localName === 'details'))
      have.removeAttribute(name);
  for (const a of want.attributes)
    if (have.getAttribute(a.name) !== a.value) have.setAttribute(a.name, a.value);
  morphChildren(have, want);
}

/** Whether `want` is `have` changed (else it replaces it); a page is the same page only with the same source. */
function sameNode(have: Node, want: Node): boolean {
  if (have.nodeType !== want.nodeType || have.nodeName !== want.nodeName) return false;
  if (!(have instanceof Element) || !(want instanceof Element)) return true;
  return have.getAttribute('data-key') === want.getAttribute('data-key');
}

function morphChildren(have: Node, want: Node): void {
  const next = [...want.childNodes];
  for (const [i, w] of next.entries()) {
    const h = have.childNodes[i];
    if (!h) have.appendChild(w);
    else if (sameNode(h, w)) morphNode(h, w);
    else have.replaceChild(w, h);
  }
  while (have.childNodes.length > next.length) have.lastChild?.remove();
}

/**
 * Puts `html` into `el` by changing the nodes already there: a message being written
 * grows a word at a time, which is a longer text node, or a new paragraph or item added
 * at the end. Nothing is taken out unless the Markdown itself changed shape. Replaced
 * whole with each new word, the message lost its place in WebKit (Safari, the Mac app):
 * a reader scrolled up into it was put at its top, and one at the end was no longer
 * followed.
 */
function patchHtml(el: HTMLElement, html: string): void {
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  morphChildren(el, tpl.content);
}

export function Markdown({ text, streaming }: { text: string; streaming?: boolean }): JSX.Element {
  const md = useMd();
  const ref = useRef<HTMLDivElement>(null);
  const html = useMemo(() => (md ? md.renderMarkdown(text) : null), [md, text]);
  const shownRef = useRef<string | null>(null);

  // Before the highlighting below, and before the browser draws.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || html === null || shownRef.current === html) return;
    shownRef.current = html;
    patchHtml(el, html);
  }, [html]);

  // Pages are shown as soon as their block is complete, while the rest is still being written.
  useEffect(() => {
    if (md && ref.current) md.renderPagesIn(ref.current, streaming === true);
  }, [md, html, streaming]);

  const theme = resolvedTheme.value;
  useEffect(() => {
    if (!md || streaming || !ref.current) return;
    void md.highlightIn(ref.current);
    void md.renderDiagramsIn(ref.current, theme);
  }, [md, html, streaming, theme]);

  if (html === null)
    return (
      <div class={`md ${streaming ? 'streaming' : ''}`} data-plain>
        <p class="md-plain">{text}</p>
      </div>
    );
  return (
    // oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- delegated handler for the real <button>s rendered inside the markdown; its content is set by patchHtml
    <div ref={ref} class={`md ${streaming ? 'streaming' : ''}`} onClick={onMdClick} />
  );
}
